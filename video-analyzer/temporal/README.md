# temporal — online battle-event fusion

Temporal model over structured observations. It replaces the per-frame scene
classifier plus `SCENE_CONFIRM_S`, `MENU_END_S` and `RESULT_CONFIRM_S` with a
learned 7-state HMM that outputs one battle session, death episodes and
kill-feed events.

This is milestone 1: offline prototype, no changes to `live/`, `recognition/` or
`detect/`. The observation schema is **v1 and frozen** for the main agent to
wire.

Full evaluation, protocols and integration contract:
**`docs/temporal-eval.md`**.

## Quick start

Run from `video-analyzer/` with `python`:

```powershell
python -m temporal build          # observation + label JSONL for m1129
python -m temporal fit            # model -> temporal/models/hmm.json
python -m temporal eval           # metrics + failure-review.html (~14 s)
python -m unittest discover -s temporal/tests -t .
```

## Consume

```powershell
python -m temporal stream --model temporal/models/hmm.json --match-id live
```

Write one observation per line to stdin, read one event per line from stdout:

```json
{
  "t": 157.0,
  "timer": { "visible": true, "seconds": 209 },
  "map": false,
  "death_banner": false,
  "respawn": null,
  "finish_banner": false,
  "result_screen": false,
  "hud": true,
  "menu": false,
  "feed": { "marker": "kill", "victim": "name", "event_id": "row-42" }
}
```

Events: `ready`, `session_start`, `session_end`, `death_start`, `death_end`,
`kill_feed`, `eof` (plus `error` on a malformed line). Missing fields are
`unknown`, not `false`.

## What is in the box

| file                          | purpose                                  |
| ----------------------------- | ---------------------------------------- |
| `schema.py`                   | observation JSON contract                |
| `features.py`                 | quantisation + overlay-reset encoding    |
| `annotation.py`, `render.py`  | labels and the observation renderer      |
| `synth.py`                    | generated matches for training/stress    |
| `hmm.py`, `fusion.py`         | learned model and online decoder         |
| `metrics.py`, `evaluate.py`   | session/death/kill metrics and protocols |
| `cli.py`, `report.py`         | commands and the HTML review page        |
| `data/annotations/m1129.json` | hand-verified timeline                   |
| `models/hmm.json`             | fitted model                             |
| `reports/failure-review.html` | failure review                           |
| `tests/`                      | 50 unittest tests                        |

The fit is closed-form from labels; there are no hand-written hold timers. The
only non-model constant is the lifetime of a persistent kill-feed row, and it is
bypassed when the adapter supplies `event_id`.
