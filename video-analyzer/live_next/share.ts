/**
 * One anonymized battle sample, written when the pipeline closes a session.
 *
 * The document deliberately carries no player names, account ids, tokens or
 * recording paths: those stay in the overlay and in the local log. The GUI
 * re-anonymizes whatever it receives, so this file is already the smallest
 * useful shape rather than a dump that later gets redacted.
 */

export type SessionEventKind = "kill" | "death" | "assist";

export type SessionEvent = {
  kind: SessionEventKind;
  /** Seconds on the pipeline clock. */
  t: number;
};

export type SessionSummary = {
  battleId: number;
  sessionId: number;
  /** Pipeline time of the session_start / session_end event. */
  startedAt: number;
  endedAt: number;
  kills: number;
  deaths: number;
  events: SessionEvent[];
};

const EVENT_KINDS = new Set<string>(["kill", "death", "assist"]);
const MAX_EVENTS = 4000;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * `null` means "nothing worth sharing": a session that never saw a kill or a
 * death is menu/replay noise, not a battle. Assists are not included because
 * the live pipeline cannot count them; sending 0 would claim a measurement we
 * never made.
 */
export function buildSessionSample(
  summary: SessionSummary,
): Record<string, unknown> | null {
  const { battleId, sessionId, startedAt, endedAt, kills, deaths } = summary;
  if (!finite(battleId) || !finite(startedAt) || !finite(endedAt)) return null;
  if (!finite(kills) || !finite(deaths) || kills < 0 || deaths < 0) return null;
  if (kills + deaths === 0) return null;

  const playerEvents: SessionEvent[] = [];
  for (const event of summary.events ?? []) {
    if (!EVENT_KINDS.has(event.kind) || !finite(event.t)) continue;
    playerEvents.push({
      kind: event.kind,
      t: Math.round(event.t * 1000) / 1000,
    });
    if (playerEvents.length >= MAX_EVENTS) break;
  }

  const sample: Record<string, unknown> = {
    kind: "battle_events",
    source_id: `live:${battleId}:${Math.round(startedAt * 1000)}`,
    local_source: "live_next",
    self: { kills, deaths },
  };
  if (sessionId > 0) {
    sample.session_index = sessionId;
  }
  const duration = endedAt - startedAt;
  if (duration > 0) {
    sample.battle = { duration_s: Math.round(duration * 10) / 10 };
  }
  if (playerEvents.length) {
    sample.events = playerEvents;
  }
  return sample;
}

/** Writes into the inbox the GUI drains; the GUI owns consent, not this file. */
export async function writeSessionSample(
  dir: string,
  sample: Record<string, unknown>,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const source = typeof sample.source_id === "string"
    ? sample.source_id
    : "live";
  const safe = source.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80);
  const name = `${crypto.randomUUID()}-${safe}.json`;
  const path = `${dir.replace(/[\\/]+$/, "")}/${name}`;
  // Write then rename: the GUI scans for *.json, so a half-written sample must
  // never be visible under that suffix.
  const temp = `${path}.tmp`;
  await Deno.writeTextFile(temp, JSON.stringify(sample, null, 2) + "\n", {
    mode: 0o600,
  });
  await Deno.rename(temp, path);
  return path;
}
