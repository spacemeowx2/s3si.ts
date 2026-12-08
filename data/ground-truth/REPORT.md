# Ground-truth diff report

Generated 2026-12-08T12:08:37.758Z by `src/ground_truth` from 2 local source(s) and truth eval-truth.

A local value the pipeline never produced is shown as `— (truth x)`: that is a gap, not an error. Only a `**local** vs truth` cell is a disagreement, and only those ever ask for a human.

## 1. Coverage

| item | count |
| --- | ---: |
| matches compared | 4 |
| confirmed | 1 |
| needs review | 1 |
| ambiguous pairing | 0 |
| no truth match | 2 |

## 2. Per-match diff

| match | verdict | truth | rule | stage | outcome | D | K+A | SP | paint |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29_07-04-37@live_next | confirmed | 2026-11-29_07-04-37 | — | — | — (truth LOSE) | = 7 | — (truth 16) | — (truth 4) | — (truth 1360) |
| 2026-11-29_07-04-37@scanner-labels | needs_review | 2026-11-29_07-04-37 | — | Robo ROM-en (—) | — (truth LOSE) | — (truth 7) | — (truth 16) | — (truth 4) | — (truth 1360) |
| 2026-12-01_08-07-44 | unaligned | — | — | — | — | — | — | — | — |
| 2026-12-04_14-25-56 | unaligned | — | — | — | — | — | — | — | — |

## 3. Accuracy per field

| field | compared | matched | accuracy | mean abs delta |
| --- | ---: | ---: | ---: | ---: |
| self.deaths | 1 | 1 | 100.0% | 0.00 |
| self.kills | 1 | 1 | 100.0% | 0.00 |

## 4. Event timing

| event | compared | precision | recall | mean abs delta |
| --- | ---: | ---: | ---: | ---: |
| death | 1 | 100.0% | 100.0% | 0.26 s |
| kill | 1 | 100.0% | 100.0% | — |

## 5. Correction samples

| total | auto | needs review | confirm | fill | replace |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 14 | 14 | 0 | 2 | 12 | 0 |

## 6. Notes

- Diffs are generated offline from stored truth; no network call was made.
- 2026-11-29_07-04-37@scanner-labels: no field could be compared: this local producer has no value the truth is able to check (missing self identity or results table)
- 2026-12-01_08-07-44: no truth record for this recording
- 2026-12-04_14-25-56: no truth record for this recording
