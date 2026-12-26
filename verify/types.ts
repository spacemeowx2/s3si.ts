export type Severity = "error" | "warn" | "info";

export type CheckStatus = "pass" | "fail" | "warn" | "skip";

export interface Finding {
  ruleId: string;
  severity: Severity;
  file?: string;
  line?: number;
  message: string;
  why: string;
  fix: string;
}

export interface CommandCheckResult {
  id: string;
  name: string;
  command: string;
  cwd: string;
  status: CheckStatus;
  durationMs: number;
  exitCode: number | null;
  summary: string;
  outputTail?: string;
}

export interface GuardrailReport {
  targetDir: string;
  status: CheckStatus;
  durationMs: number;
  commands: CommandCheckResult[];
  findings: Finding[];
}

export interface FeatureEntry {
  id: string;
  title: string;
  userFacingName: string;
  area: "cli" | "analyzer" | "gui";
  ownerPaths: string[];
  description: string;
  invariants: string[];
  uiSelectors?: Record<string, string>;
  states?: string[];
  verifiers: string[];
}

export interface VisualScenario {
  id: string;
  title: string;
  featureId: string;
  kind: "gui" | "native" | "overlay" | "companion" | "replay";
  viewport: { width: number; height: number };
  state: string;
  caption?: string;
  waitFor?: string;
  /**
   * Layout document served at `/layout.json` for overlay scenarios, so a
   * variant (for example `chartStyle: "classic"`) is captured through the same
   * path a real OBS browser source uses.
   */
  layout?: Record<string, unknown>;
  /**
   * `optional` marks a scenario introduced by the PR itself: origin/main has
   * no matching UI yet, so it is captured but not diffed until a later run
   * (after merge) finds a baseline.
   */
  baseline?: "required" | "optional";
}

export interface VisualGate {
  threshold: number;
  channelTolerance?: number;
  scenarios: VisualScenario[];
}

export interface FeatureMap {
  version: number;
  repo: string;
  features: FeatureEntry[];
  visualGate?: VisualGate;
}

export interface StateInvariantResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
  counterexample?: string[];
}

export interface ExtractedTransition {
  from: string;
  to: string;
  trigger: string;
  file: string;
  line: number;
}

export interface ModelCheckReport {
  status: CheckStatus;
  durationMs: number;
  liveManagerPresent: boolean;
  statesExplored: number;
  transitionsExplored: number;
  invariants: StateInvariantResult[];
  codeAuditFindings: Finding[];
  extractedStates: string[];
  extractedTransitions: ExtractedTransition[];
  mermaid: string;
}

export interface RuntimeScenarioResult {
  id: string;
  name: string;
  featureId: string;
  status: CheckStatus;
  durationMs: number;
  details: string;
  screenshots: string[];
  assertions: Array<{ name: string; passed: boolean; detail?: string }>;
}

export interface FuzzSummary {
  seed: number;
  steps: number;
  passed: boolean;
  consoleErrors: string[];
  pageErrors: string[];
  invariantViolations: string[];
  statesVisited: string[];
  durationMs: number;
}

export interface RuntimeReport {
  status: CheckStatus;
  durationMs: number;
  browserPath: string | null;
  scenarios: RuntimeScenarioResult[];
  fuzz: FuzzSummary | null;
  screenshots: Array<{ name: string; path: string; caption: string }>;
}

export interface PrContext {
  source: "pr" | "ref" | "workspace";
  prNumber?: number;
  title?: string;
  url?: string;
  author?: string;
  headBranch?: string;
  baseBranch?: string;
  headSha: string;
  baseSha?: string;
  targetDir: string;
  worktreeCreated: boolean;
  changedFiles: string[];
  affectedFeatures: string[];
}

export interface AcceptanceReport {
  schemaVersion: number;
  generatedAt: string;
  verdict: "PASS" | "PASS_WITH_WARNINGS" | "FAIL";
  summary: string;
  context: PrContext;
  staticReport?: GuardrailReport;
  modelReport?: ModelCheckReport;
  runtimeReport?: RuntimeReport;
  artifacts: {
    runDir: string;
    reportJson: string;
    reportMd: string;
    stateChartMmd?: string;
    viewerHtml: string;
    screenshots: string[];
  };
}
