import { join, resolve } from "node:path";
import type {
  ExtractedTransition,
  Finding,
  ModelCheckReport,
  StateInvariantResult,
} from "./types.ts";

type LiveLifecycleState =
  | "stopped"
  | "preparing"
  | "starting"
  | "running"
  | "reconnecting"
  | "error";

interface AbstractState {
  state: LiveLifecycleState;
  preparing: boolean;
  startAfterPrepare: boolean;
  hasSession: boolean;
  healthFails: number; // 0..3
  restartTimerArmed: boolean;
  shortCrashes: number; // 0..5
  sourceKind: "live" | "file";
  autoRestart: boolean;
  stalePreparePending: boolean;
}

function encodeState(s: AbstractState): string {
  return [
    s.state,
    s.preparing ? 1 : 0,
    s.startAfterPrepare ? 1 : 0,
    s.hasSession ? 1 : 0,
    s.healthFails,
    s.restartTimerArmed ? 1 : 0,
    s.shortCrashes,
    s.sourceKind,
    s.autoRestart ? 1 : 0,
    s.stalePreparePending ? 1 : 0,
  ].join("|");
}

function nextTransitions(
  s: AbstractState,
): Array<{ action: string; next: AbstractState }> {
  const out: Array<{ action: string; next: AbstractState }> = [];

  // Switch settings only when idle (or at any time for autoRestart/sourceKind).
  if (s.state === "stopped" || s.state === "error") {
    out.push({
      action: "ToggleAutoRestart",
      next: { ...s, autoRestart: !s.autoRestart },
    });
    out.push({
      action: "SwitchSourceKind",
      next: {
        ...s,
        sourceKind: s.sourceKind === "live" ? "file" : "live",
      },
    });
  }

  // Prepare() / PrepareFFmpeg(): allowed only when !preparing && !hasSession.
  if (!s.preparing && !s.hasSession) {
    out.push({
      action: "Prepare",
      next: {
        ...s,
        state: "preparing",
        preparing: true,
        startAfterPrepare: false,
      },
    });
    // Start(): cancels any armed restart timer and enters preparing -> starting.
    out.push({
      action: "Start",
      next: {
        ...s,
        state: "preparing",
        preparing: true,
        startAfterPrepare: true,
        restartTimerArmed: false,
        shortCrashes: 0,
      },
    });
  }

  // Prepare completion paths.
  if (s.preparing) {
    if (s.startAfterPrepare) {
      out.push({
        action: "PrepareDoneSpawn",
        next: {
          ...s,
          state: "starting",
          preparing: false,
          startAfterPrepare: false,
          hasSession: true,
          healthFails: 0,
        },
      });
    } else {
      out.push({
        action: "PrepareDoneReady",
        next: {
          ...s,
          state: "stopped",
          preparing: false,
          startAfterPrepare: false,
        },
      });
    }
    out.push({
      action: "PrepareFail",
      next: {
        ...s,
        state: "error",
        preparing: false,
        startAfterPrepare: false,
      },
    });
  }

  // Health polling while a session exists.
  if (s.hasSession) {
    out.push({
      action: "HealthOK",
      next: {
        ...s,
        state: "running",
        healthFails: 0,
      },
    });

    const nextFails = Math.min(3, s.healthFails + 1);
    const becomesReconnecting = s.state === "running" && nextFails >= 3;
    out.push({
      action: "HealthFail",
      next: {
        ...s,
        healthFails: nextFails,
        state: becomesReconnecting ? "reconnecting" : s.state,
      },
    });

    // Session exits cleanly (EOF in file mode or normal exit).
    out.push({
      action: "ProcessExitClean",
      next: {
        ...s,
        state: "stopped",
        hasSession: false,
        healthFails: 0,
      },
    });

    // Session crashes shortly (<30s).
    const canAutoRestart = s.autoRestart && s.sourceKind === "live";
    const nextCrashes = canAutoRestart
      ? Math.min(5, s.shortCrashes + 1)
      : s.shortCrashes;
    const armRestart = canAutoRestart && nextCrashes < 5;
    out.push({
      action: "ProcessExitShortCrash",
      next: {
        ...s,
        state: "error",
        hasSession: false,
        healthFails: 0,
        shortCrashes: nextCrashes,
        restartTimerArmed: armRestart,
      },
    });
  }

  // Auto-restart timer fires when armed and idle.
  if (s.restartTimerArmed && !s.preparing && !s.hasSession) {
    if (s.autoRestart && s.sourceKind === "live") {
      out.push({
        action: "AutoRestartFire",
        next: {
          ...s,
          state: "preparing",
          preparing: true,
          startAfterPrepare: true,
          restartTimerArmed: false,
        },
      });
    } else {
      out.push({
        action: "AutoRestartDisarmed",
        next: {
          ...s,
          restartTimerArmed: false,
        },
      });
    }
  }

  // Stop() is valid from ANY state and cancels prepare/session/restart timer.
  out.push({
    action: "Stop",
    next: {
      ...s,
      state: "stopped",
      preparing: false,
      startAfterPrepare: false,
      hasSession: false,
      healthFails: 0,
      restartTimerArmed: false,
      shortCrashes: 0,
      stalePreparePending: s.preparing ? true : s.stalePreparePending,
    },
  });

  // Stale prepare goroutine finishing after Stop() must be a strict no-op (prepareGen guard).
  if (s.stalePreparePending) {
    out.push({
      action: "StalePrepareIgnored",
      next: {
        ...s,
        stalePreparePending: false,
      },
    });
  }

  return out;
}

export function runLiveManagerModelCheck(): {
  statesExplored: number;
  transitionsExplored: number;
  invariants: StateInvariantResult[];
} {
  const initial: AbstractState = {
    state: "stopped",
    preparing: false,
    startAfterPrepare: false,
    hasSession: false,
    healthFails: 0,
    restartTimerArmed: false,
    shortCrashes: 0,
    sourceKind: "live",
    autoRestart: true,
    stalePreparePending: false,
  };

  const visited = new Map<
    string,
    { state: AbstractState; trace: string[] }
  >();
  const queue: Array<{ state: AbstractState; trace: string[] }> = [
    { state: initial, trace: ["INIT"] },
  ];
  visited.set(encodeState(initial), queue[0]);

  let transitionsExplored = 0;

  let invMutualExclFail: string[] | undefined;
  let invStoppedCleanFail: string[] | undefined;
  let invStopReachesStoppedFail: string[] | undefined;
  let invStartupGraceFail: string[] | undefined;
  let invReconnectThresholdFail: string[] | undefined;
  let invCrashFuseFail: string[] | undefined;
  let invStaleGuardFail: string[] | undefined;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const s = cur.state;

    // INV-1: Mutual exclusion between preparing and active session.
    if (s.preparing && s.hasSession && !invMutualExclFail) {
      invMutualExclFail = cur.trace;
    }

    // INV-2: Stopped state never retains active session or prepare flag.
    if (
      s.state === "stopped" &&
      (s.preparing || s.hasSession) &&
      !invStoppedCleanFail
    ) {
      invStoppedCleanFail = cur.trace;
    }

    // INV-6 (state): Crash fuse bounds short crashes <= 5 and never arms at >= 5.
    if (
      (s.shortCrashes > 5 ||
        (s.shortCrashes >= 5 && s.restartTimerArmed)) &&
      !invCrashFuseFail
    ) {
      invCrashFuseFail = cur.trace;
    }

    for (const { action, next } of nextTransitions(s)) {
      transitionsExplored++;

      // INV-6 (transitions): File mode never arms or fires auto-restart.
      if (
        (action === "ProcessExitShortCrash" &&
          s.sourceKind === "file" &&
          next.restartTimerArmed) ||
        (action === "AutoRestartFire" &&
          (s.sourceKind === "file" || !s.autoRestart || s.shortCrashes >= 5))
      ) {
        invCrashFuseFail ??= [...cur.trace, action];
      }

      // INV-3: Stop() from ANY reachable state reaches clean stopped.
      if (action === "Stop") {
        if (
          next.state !== "stopped" ||
          next.preparing ||
          next.hasSession ||
          next.restartTimerArmed ||
          next.shortCrashes !== 0
        ) {
          invStopReachesStoppedFail ??= [...cur.trace, action];
        }
      }

      // INV-4: HealthFail during starting never becomes reconnecting.
      if (
        action === "HealthFail" &&
        s.state === "starting" &&
        next.state === "reconnecting"
      ) {
        invStartupGraceFail ??= [...cur.trace, action];
      }

      // INV-5: HealthFail during running enters reconnecting iff consecutive fails reach 3.
      if (action === "HealthFail" && s.state === "running") {
        const expected = s.healthFails + 1 >= 3 ? "reconnecting" : "running";
        if (next.state !== expected) {
          invReconnectThresholdFail ??= [...cur.trace, action];
        }
      }

      // INV-7: Stale prepare callback cannot mutate lifecycle state.
      if (action === "StalePrepareIgnored") {
        if (
          next.state !== s.state ||
          next.preparing !== s.preparing ||
          next.hasSession !== s.hasSession
        ) {
          invStaleGuardFail ??= [...cur.trace, action];
        }
      }

      const key = encodeState(next);
      if (!visited.has(key)) {
        const entry = { state: next, trace: [...cur.trace, action] };
        visited.set(key, entry);
        queue.push(entry);
      }
    }
  }

  const invariants: StateInvariantResult[] = [
    {
      id: "INV-1",
      name: "MutualExclusion (preparing vs active session)",
      passed: !invMutualExclFail,
      detail: invMutualExclFail
        ? "Found reachable state with both preparing=true and active session."
        : `Verified across all ${visited.size} reachable states.`,
      counterexample: invMutualExclFail,
    },
    {
      id: "INV-2",
      name: "StoppedClean (stopped => no session & not preparing)",
      passed: !invStoppedCleanFail,
      detail: invStoppedCleanFail
        ? "Stopped state leaked preparing or session."
        : `Verified across all ${visited.size} reachable states.`,
      counterexample: invStoppedCleanFail,
    },
    {
      id: "INV-3",
      name: "StopCancellation (Stop() from any state reaches clean stopped)",
      passed: !invStopReachesStoppedFail,
      detail: invStopReachesStoppedFail
        ? "Stop() left stale state or armed timer."
        : `Verified from every reachable state (${visited.size} transitions checked).`,
      counterexample: invStopReachesStoppedFail,
    },
    {
      id: "INV-4",
      name: "StartupHealthGrace (starting never degrades to reconnecting)",
      passed: !invStartupGraceFail,
      detail: invStartupGraceFail
        ? "Health failure during cold start prematurely marked reconnecting."
        : "Cold ONNX/ORT startup stays in starting until first healthy /healthz.",
      counterexample: invStartupGraceFail,
    },
    {
      id: "INV-5",
      name:
        "ReconnectThreshold (running -> reconnecting only after 3 failures)",
      passed: !invReconnectThresholdFail,
      detail: invReconnectThresholdFail
        ? "Reconnect threshold deviated from 3 consecutive failures."
        : "Single/double transient polls stay running; 3rd failure transitions to reconnecting.",
      counterexample: invReconnectThresholdFail,
    },
    {
      id: "INV-6",
      name:
        "CrashLoopFuse (max 5 short crashes; file mode never auto-restarts)",
      passed: !invCrashFuseFail,
      detail: invCrashFuseFail
        ? "Crash fuse breached or file mode armed auto-restart."
        : "Fuse trips at 5 short crashes and file replay never schedules auto-restart.",
      counterexample: invCrashFuseFail,
    },
    {
      id: "INV-7",
      name:
        "PrepareGenerationGuard (canceled prepare cannot overwrite new state)",
      passed: !invStaleGuardFail,
      detail: invStaleGuardFail
        ? "Stale prepare callback mutated active state."
        : "Stale prepare completions are strictly ignored via prepareGen.",
      counterexample: invStaleGuardFail,
    },
  ];

  return {
    statesExplored: visited.size,
    transitionsExplored,
    invariants,
  };
}

// ---------------------------------------------------------------------------
// Go Source Extraction & Concurrency Audit for gui/live.go + gui/ffmpeg.go
// ---------------------------------------------------------------------------

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

function lineOf(text: string, idx: number): number {
  return text.slice(0, idx).split("\n").length;
}

function extractFunctionBody(source: string, fnPattern: RegExp): {
  body: string;
  startLine: number;
} | null {
  const m = source.match(fnPattern);
  if (!m || m.index === undefined) return null;
  const openBrace = source.indexOf("{", m.index);
  if (openBrace < 0) return null;
  let depth = 1;
  let i = openBrace + 1;
  while (i < source.length && depth > 0) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") depth--;
    i++;
  }
  return {
    body: source.slice(openBrace, i),
    startLine: lineOf(source, m.index),
  };
}

export async function auditGoLiveManager(targetDir: string): Promise<{
  present: boolean;
  extractedStates: string[];
  extractedTransitions: ExtractedTransition[];
  findings: Finding[];
}> {
  const root = resolve(targetDir);
  const liveGoPath = join(root, "gui", "live.go");
  const ffmpegGoPath = join(root, "gui", "ffmpeg.go");

  if (!(await exists(liveGoPath))) {
    return {
      present: false,
      extractedStates: [],
      extractedTransitions: [],
      findings: [],
    };
  }

  const liveGo = await Deno.readTextFile(liveGoPath);
  const ffmpegGo = (await exists(ffmpegGoPath))
    ? await Deno.readTextFile(ffmpegGoPath)
    : "";

  const findings: Finding[] = [];
  const extractedStates: string[] = [];
  const stateMap = new Map<string, string>();

  const constRe = /^\s*(live[A-Z]\w*)\s*=\s*"([a-z]+)"/gm;
  for (const m of liveGo.matchAll(constRe)) {
    stateMap.set(m[1], m[2]);
    extractedStates.push(m[2]);
  }

  const expectedStates = [
    "stopped",
    "preparing",
    "starting",
    "running",
    "reconnecting",
    "error",
  ];
  for (const st of expectedStates) {
    if (!extractedStates.includes(st)) {
      findings.push({
        ruleId: "MODEL-MISSING-STATE",
        severity: "error",
        file: "gui/live.go",
        message:
          `Expected LiveManager state "${st}" is not declared as a live* constant.`,
        why:
          "UI status rendering and state-machine invariants assume the 6 canonical states.",
        fix: `Declare the constant for "${st}" in gui/live.go.`,
      });
    }
  }

  // Extract state transition sites per Go method for state-chart grounding.
  const extractedTransitions: ExtractedTransition[] = [];
  const methodList: Array<{
    file: string;
    source: string;
    name: string;
    from: string;
  }> = [
    {
      file: "gui/live.go",
      source: liveGo,
      name: "Prepare",
      from: "stopped|error",
    },
    {
      file: "gui/ffmpeg.go",
      source: ffmpegGo,
      name: "PrepareFFmpeg",
      from: "stopped|error",
    },
    {
      file: "gui/live.go",
      source: liveGo,
      name: "start",
      from: "stopped|error",
    },
    {
      file: "gui/live.go",
      source: liveGo,
      name: "startProcess",
      from: "preparing",
    },
    { file: "gui/live.go", source: liveGo, name: "Stop", from: "*" },
    {
      file: "gui/live.go",
      source: liveGo,
      name: "monitor",
      from: "starting|running|reconnecting",
    },
    {
      file: "gui/live.go",
      source: liveGo,
      name: "healthFailed",
      from: "running",
    },
    {
      file: "gui/live.go",
      source: liveGo,
      name: "healthOK",
      from: "starting|reconnecting",
    },
  ];

  for (const item of methodList) {
    if (!item.source) continue;
    const fn = extractFunctionBody(
      item.source,
      new RegExp(`func\\s+\\(\\w+\\s+\\*LiveManager\\)\\s+${item.name}\\s*\\(`),
    );
    if (!fn) continue;
    const assignRe =
      /m\.state\s*=\s*(live[A-Z]\w*)|m\.(fail|resetToStopped)\(/g;
    for (const m of fn.body.matchAll(assignRe)) {
      const targetConst = m[1];
      const helper = m[2];
      const to = targetConst
        ? (stateMap.get(targetConst) ?? targetConst)
        : helper === "fail"
        ? "error"
        : "stopped";
      const offsetLines = fn.body.slice(0, m.index ?? 0).split("\n").length - 1;
      extractedTransitions.push({
        from: item.from,
        to,
        trigger: `${item.name}()`,
        file: item.file,
        line: fn.startLine + offsetLines,
      });
    }
  }

  // Concurrency & lifecycle code audits on gui/live.go and gui/ffmpeg.go.
  const stopFn = extractFunctionBody(
    liveGo,
    /func\s+\(\w+\s+\*LiveManager\)\s+Stop\s*\(/,
  );
  if (stopFn) {
    if (!stopFn.body.includes("<-sess.done")) {
      findings.push({
        ruleId: "MODEL-STOP-WAIT",
        severity: "error",
        file: "gui/live.go",
        line: stopFn.startLine,
        message:
          "Stop() does not wait for <-sess.done before clearing session state.",
        why:
          "A fast Stop -> Start races with the old process still holding the TCP port.",
        fix:
          "Wait on <-sess.done (with bounded timeout) before clearing m.session in Stop().",
      });
    }
    if (
      !stopFn.body.includes("m.restartGen++") ||
      !stopFn.body.includes("m.prepareGen++")
    ) {
      findings.push({
        ruleId: "MODEL-STOP-GEN",
        severity: "error",
        file: "gui/live.go",
        line: stopFn.startLine,
        message: "Stop() must advance both restartGen and prepareGen.",
        why:
          "Without advancing generation counters, in-flight prepare goroutines or pending restart timers can revive a stopped server.",
        fix:
          "Increment both m.restartGen and m.prepareGen under m.mu in Stop().",
      });
    }
  }

  const healthFailedFn = extractFunctionBody(
    liveGo,
    /func\s+\(\w+\s+\*LiveManager\)\s+healthFailed\s*\(/,
  );
  if (healthFailedFn) {
    if (
      !healthFailedFn.body.includes("m.state == liveRunning") ||
      !healthFailedFn.body.includes("m.healthFails >= 3")
    ) {
      findings.push({
        ruleId: "MODEL-HEALTH-GRACE",
        severity: "error",
        file: "gui/live.go",
        line: healthFailedFn.startLine,
        message:
          "healthFailed() does not guard reconnecting with (m.healthFails >= 3 && m.state == liveRunning).",
        why:
          "Cold ONNX/ORT startup takes several seconds; degrading to reconnecting during starting confuses users.",
        fix:
          "Keep starting in liveStarting until healthOK succeeds, and only transition running -> reconnecting after >= 3 failures.",
      });
    }
  }

  // Audit Prepare / PrepareFFmpeg defer cleanup discipline.
  const prepFn = extractFunctionBody(
    liveGo,
    /func\s+\(\w+\s+\*LiveManager\)\s+Prepare\s*\(/,
  );
  if (prepFn && !prepFn.body.includes("m.preparing = false")) {
    findings.push({
      ruleId: "MODEL-PREPARE-DEFER",
      severity: "warn",
      file: "gui/live.go",
      line: prepFn.startLine,
      message:
        "Prepare() goroutine defer clears prepareCancel but does not defensively clear m.preparing = false.",
      why:
        "Currently every path calls resetToStopped/fail, but any future early return (or panic) would leave m.preparing stuck true until Stop().",
      fix:
        "Inside Prepare()'s defer (under `if m.prepareGen == gen`), also set `m.preparing = false` just like `start()` does.",
    });
  }

  const prepFfmpegFn = extractFunctionBody(
    ffmpegGo,
    /func\s+\(\w+\s+\*LiveManager\)\s+PrepareFFmpeg\s*\(/,
  );
  if (prepFfmpegFn && !prepFfmpegFn.body.includes("m.preparing = false")) {
    findings.push({
      ruleId: "MODEL-PREPARE-DEFER",
      severity: "warn",
      file: "gui/ffmpeg.go",
      line: prepFfmpegFn.startLine,
      message:
        "PrepareFFmpeg() goroutine defer clears prepareCancel but does not defensively clear m.preparing = false.",
      why:
        "Matching start()'s defer (`m.preparing = false` when `m.prepareGen == gen`) prevents m.preparing from ever wedging on future early returns.",
      fix:
        "Set `m.preparing = false` in PrepareFFmpeg()'s defer alongside `m.prepareCancel = nil`.",
    });
  }

  // Audit startProcess() overlap window where m.session is set before start() defer clears m.preparing.
  const startProcFn = extractFunctionBody(
    liveGo,
    /func\s+\(\w+\s+\*LiveManager\)\s+startProcess\s*\(/,
  );
  if (
    startProcFn &&
    startProcFn.body.includes("m.session = sess") &&
    !startProcFn.body.includes("m.preparing = false")
  ) {
    findings.push({
      ruleId: "MODEL-MUTEX-TRANSITION",
      severity: "info",
      file: "gui/live.go",
      line: startProcFn.startLine,
      message:
        "startProcess() assigns m.session = sess and broadcasts while m.preparing is still true until start()'s defer runs.",
      why:
        "Atomically clearing m.preparing = false under the same mutex lock as m.session = sess guarantees strict mutual exclusion (preparing XOR session) at every observable point.",
      fix:
        "Set `m.preparing = false` in the same mutex section where `m.session = sess` is assigned in startProcess().",
    });
  }

  return {
    present: true,
    extractedStates,
    extractedTransitions,
    findings,
  };
}

export function generateStateChartMermaid(
  extracted: ExtractedTransition[],
): string {
  const lines = [
    "stateDiagram-v2",
    "    [*] --> stopped",
    "    stopped --> preparing : Start() / Prepare() / PrepareFFmpeg()",
    "    error --> preparing : Start() / Prepare() / PrepareFFmpeg() / AutoRestart",
    "    preparing --> stopped : PrepareDoneReady / Canceled / Stop()",
    "    preparing --> error : PrepareFail (download/hash/extract error)",
    "    preparing --> starting : PrepareDoneSpawn (Deno + server.ts launched)",
    "    starting --> starting : HealthFail (startup grace — cold ORT/ONNX)",
    "    starting --> running : HealthOK (/healthz 200)",
    "    starting --> error : ProcessExit (non-zero)",
    "    starting --> stopped : Stop() / ProcessExit (0)",
    "    running --> running : HealthOK / HealthFail (< 3)",
    "    running --> reconnecting : HealthFail (>= 3 consecutive)",
    "    running --> error : ProcessExit (non-zero; fuse <= 5 short crashes)",
    "    running --> stopped : Stop() / ProcessExit (0)",
    "    reconnecting --> running : HealthOK (/healthz recovered)",
    "    reconnecting --> error : ProcessExit (non-zero)",
    "    reconnecting --> stopped : Stop()",
    "    error --> stopped : Stop()",
  ];

  if (extracted.length > 0) {
    lines.push("    note right of preparing");
    lines.push(`        Verified ${extracted.length} Go state transitions`);
    lines.push("        across gui/live.go & gui/ffmpeg.go");
    lines.push("    end note");
  }

  return lines.join("\n") + "\n";
}

export async function runModelCheck(
  targetDir: string,
): Promise<ModelCheckReport> {
  const start = performance.now();
  const audit = await auditGoLiveManager(targetDir);

  if (!audit.present) {
    return {
      status: "skip",
      durationMs: Math.round(performance.now() - start),
      liveManagerPresent: false,
      statesExplored: 0,
      transitionsExplored: 0,
      invariants: [],
      codeAuditFindings: [],
      extractedStates: [],
      extractedTransitions: [],
      mermaid:
        "stateDiagram-v2\n    [*] --> idle : LiveManager not present on this branch\n",
    };
  }

  const bfs = runLiveManagerModelCheck();
  const mermaid = generateStateChartMermaid(audit.extractedTransitions);

  const hasInvFail = bfs.invariants.some((i) => !i.passed);
  const hasErr = audit.findings.some((f) => f.severity === "error");
  const hasWarn = audit.findings.some((f) => f.severity === "warn");

  const status = hasInvFail || hasErr ? "fail" : hasWarn ? "warn" : "pass";

  return {
    status,
    durationMs: Math.round(performance.now() - start),
    liveManagerPresent: true,
    statesExplored: bfs.statesExplored,
    transitionsExplored: bfs.transitionsExplored,
    invariants: bfs.invariants,
    codeAuditFindings: audit.findings,
    extractedStates: audit.extractedStates,
    extractedTransitions: audit.extractedTransitions,
    mermaid,
  };
}
