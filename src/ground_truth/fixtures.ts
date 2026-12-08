/**
 * Test fixtures live in TypeScript so importing them does not need
 * `--allow-read`; the JSON files next to them are the human-facing copies used
 * by the CLI demo.
 */

import evalTruthJson from "./fixtures/eval_truth.json" with { type: "json" };
import splatnetDetailJson from "./fixtures/splatnet_detail.json" with {
  type: "json",
};
import statinkBattleJson from "./fixtures/statink_battle.json" with {
  type: "json",
};

export const evalTruth: unknown = evalTruthJson;
export const splatnetDetail: unknown = splatnetDetailJson;
export const statinkBattle: unknown = statinkBattleJson;

export const liveEvents = [
  '{"event":"session_start","type":"session_start","t":60.0,"session_id":0,"battle_id":1}',
  '{"event":"kill","type":"kill","t":97.4,"session_id":0,"battle_id":1,"victim":"a","victim_id":1,"marker":"kill","kills":1}',
  '{"event":"kill","type":"kill","t":107.2,"session_id":0,"battle_id":1,"victim":"b","victim_id":2,"marker":"kill","kills":2}',
  '{"event":"death","type":"death","t":130.3,"session_id":0,"battle_id":1,"episode_id":1,"deaths":1,"confidence":0.9}',
  '{"event":"session_end","type":"session_end","t":356.0,"session_id":0,"battle_id":1,"kills":2,"deaths":1}',
  '{"event":"session_start","type":"session_start","t":420.0,"session_id":1,"battle_id":2}',
  '{"event":"kill","type":"kill","t":450.0,"session_id":1,"battle_id":2,"victim":"c","victim_id":1,"marker":"kill","kills":1}',
  '{"event":"assist","type":"assist","t":455.0,"session_id":1,"battle_id":2,"victim":"d","victim_id":2,"marker":"assist","kills":1}',
  '{"event":"death","type":"death","t":470.0,"session_id":1,"battle_id":2,"episode_id":1,"deaths":1,"confidence":0.8}',
  '{"event":"death","type":"death","t":500.0,"session_id":1,"battle_id":2,"episode_id":2,"deaths":2,"confidence":0.8}',
  '{"event":"session_end","type":"session_end","t":560.0,"session_id":1,"battle_id":2,"kills":1,"deaths":2}',
  "",
].join("\n");

export const labelsSample = [
  '{"match_id":"2026-12-04_14-25-56","video_t":72,"event_type":"match_start","payload":{"starts_at":72,"ends_at":304,"stage_id":3,"stage_name":"Undertow Spillway","mode":null},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":73,"event_type":"minimap_roster","payload":{"stage":3,"teammates":[{"self":true,"name":"Space","weaponId":47,"abilities":["QR","SSU","SJ"]},{"self":false,"name":"noon","weaponId":1121,"abilities":[]}],"enemies":[{"name":null,"weaponId":1111,"abilities":[]}]},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":101,"event_type":"special_ready","payload":{"team":1,"slot":2,"self":true,"time_left":273},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":115,"event_type":"player_dead","payload":{"team":1,"slot":2,"self":true,"time_left":259},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":180,"event_type":"special_ready","payload":{"team":1,"slot":2,"self":true,"time_left":194},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":181,"event_type":"special_used","payload":{"team":1,"slot":2,"self":true,"time_left":193,"ready_since":180,"held_s":1},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":235,"event_type":"player_dead","payload":{"team":1,"slot":2,"self":true,"time_left":139},"source":"sendou-scanner"}',
  '{"match_id":"2026-12-04_14-25-56","video_t":304,"event_type":"result","payload":{"winner":0,"match_scores":[100,0],"replay_code":null,"teams":[{"players":[{"name":"くん","weaponId":40,"paint":944,"ka":12,"d":3,"s":3,"abilities":[["CB"]]},{"name":"Arrow","weaponId":4041,"paint":694,"ka":11,"d":6,"s":1,"abilities":[["CB"]]}]},{"players":[{"name":"らて","weaponId":1010,"paint":620,"ka":9,"d":7,"s":1,"abilities":[["ISS"]]},{"name":"Space","weaponId":47,"paint":861,"ka":4,"d":5,"s":3,"abilities":[["QR"]]}]}]},"source":"sendou-scanner"}',
  "",
].join("\n");
