# Ground-truth diff report

Generated 2026-12-08T13:31:09.560Z by `src/ground_truth` from 2 local source(s) and truth splatnet3.

A local value the pipeline never produced is shown as `— (truth x)`: that is a gap, not an error. Only a `**local** vs truth` cell is a disagreement, and only those ever ask for a human.

## 1. Coverage

| item | count |
| --- | ---: |
| matches compared | 4 |
| confirmed | 1 |
| needs review | 3 |
| ambiguous pairing | 0 |
| no truth match | 0 |

## 2. Per-match diff

| match | verdict | truth | rule | stage | outcome | D | K+A | SP | paint |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-29_07-04-37@live_next | needs_review | …MWZkNGU3NWM= | — (truth CLAM) | — (truth Robo ROM-en) | — (truth LOSE) | = 7 | — (truth 19) | — (truth 4) | — (truth 1360) |
| 2026-11-29_07-04-37@scanner-labels | needs_review | …MWZkNGU3NWM= | — (truth CLAM) | = Robo ROM-en | — (truth LOSE) | — (truth 7) | — (truth 19) | — (truth 4) | — (truth 1360) |
| 2026-12-01_08-07-44 | needs_review | …MjY3NTNhMGI= | = LOFT | — (truth Hagglefish Market) | — (truth LOSE) | — (truth 8) | — (truth 8) | — (truth 5) | — (truth 1400) |
| 2026-12-04_14-25-56 | confirmed | …NzQ2NjFjNGM= | — (truth CLAM) | = Undertow Spillway | = LOSE | = 5 | **3** vs 4 | = 3 | = 861 |

## 3. Accuracy per field

| field | compared | matched | accuracy | mean abs delta |
| --- | ---: | ---: | ---: | ---: |
| outcome | 1 | 1 | 100.0% | — |
| rule | 1 | 1 | 100.0% | — |
| self.deaths | 2 | 2 | 100.0% | 0.00 |
| self.kills | 1 | 0 | 0.0% | 4.00 |
| self.kills_plus_assists | 1 | 0 | 0.0% | 1.00 |
| self.paint | 1 | 1 | 100.0% | 0.00 |
| self.specials | 1 | 1 | 100.0% | 0.00 |
| stage | 2 | 2 | 100.0% | — |
| weapon | 3 | 3 | 100.0% | — |

## 4. Event timing

| event | compared | precision | recall | mean abs delta |
| --- | ---: | ---: | ---: | ---: |
| death | 2 | 100.0% | 100.0% | — |
| kill | 1 | 100.0% | 75.0% | — |

## 5. Correction samples

| total | auto | needs review | confirm | fill | replace |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 40 | 20 | 20 | 7 | 31 | 2 |

Needs review:

| match | field | local | truth | reason |
| --- | --- | --- | --- | --- |
| 2026-11-29_07-04-37@live_next | self.kills | 12 | 16 | local is off by -4 |
| 2026-11-29_07-04-37@scanner-labels | mode | — | BANKARA | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | outcome | — | LOSE | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | rule | — | CLAM | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.assists | — | 3 | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.deaths | — | 7 | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.kills | — | 16 | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.kills_plus_assists | — | 19 | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.paint | — | 1360 | value only the truth has, but the pairing is not certain |
| 2026-11-29_07-04-37@scanner-labels | self.specials | — | 4 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | mode | — | BANKARA | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | outcome | — | LOSE | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.assists | — | 2 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.deaths | — | 8 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.kills | — | 6 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.kills_plus_assists | — | 8 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.paint | — | 1400 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | self.specials | — | 5 | value only the truth has, but the pairing is not certain |
| 2026-12-01_08-07-44 | stage | — | Hagglefish Market | value only the truth has, but the pairing is not certain |
| 2026-12-04_14-25-56 | self.kills_plus_assists | 3 | 4 | local is off by -1 |

## 6. Notes

- Diffs are generated offline from stored truth; no network call was made.
- 2026-11-29_07-04-37@live_next: truth has no per-death timestamps; only counts are compared
- 2026-11-29_07-04-37@live_next: local weapon is unknown; a localized weapon name cannot be compared across SplatNet languages
- 2026-11-29_07-04-37@scanner-labels: truth has no per-death timestamps; only counts are compared
- 2026-12-01_08-07-44: truth has no per-death timestamps; only counts are compared
- 2026-12-04_14-25-56: truth has no per-death timestamps; only counts are compared
