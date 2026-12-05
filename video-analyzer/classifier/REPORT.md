# ROI classifier results

Branch: `feat/video-event-classifier-poc`

## What was built

A small learned ROI classifier, replacing the hand-written kill/death templates:

- Input: `160x64` RGB crops.
- Kill ROI: bottom-centre kill ribbon, `x=280 y=430 w=400 h=110` at 960×540.
- Death ROI: bottom-right death countdown/killer area,
  `x=740 y=410 w=220 h=130`.
- Model: 4 conv blocks (16/32/64/96), global average pool, linear head. ONNX
  file is ~0.3 MB.
- Training: PyTorch on CUDA, 35 epochs, AdamW, colour/translation/blur
  augmentation, positive class weighting.
- Runtime: Deno + `onnxruntime-node`; no Python at inference time.

Training data was bootstrapped from the template detector:

- 5 battles, 1062 seconds of battle time.
- 148 kill positive crops, 1,604 kill negatives.
- 76 death positive crops, 1,855 death negatives.
- Split by battle: train 0/1/2, validation 3, test 4.
- Labels come from the template events, so they are weak labels, not
  hand-verified ground truth.

## Frame-level results

| Classifier | Val F1 | Test F1 |                   Threshold |
| ---------- | -----: | ------: | --------------------------: |
| kill       |  0.990 |   0.989 |                        0.50 |
| death      |  1.000 |   0.979 | 0.65 (frame) / 0.85 (event) |

These numbers are optimistic because the test crops were selected by the
template miner. They show that the model can separate the ROI appearance, not
that the event counts are solved.

## Event-level results

`K/D` below is `API / detected`. Template is the original prefix+NCC detector.
Classifier uses threshold 0.5 for kills, 0.85 for deaths, plus a 3 s merge for
deaths.

SplatNet's `result.kill` is **kills + assists**; actual finishes are
`result.kill - result.assist`. The earlier version of this report compared
against the raw field, which inflated the denominator.

| Battle          |   API K/D | Template K/D | Classifier K/D |
| --------------- | --------: | -----------: | -------------: |
| 0 (22:58)       |       1/1 |          1/1 |            1/1 |
| 1 (23:02)       |       0/2 |          0/2 |            0/2 |
| 2 (23:08)       |       8/6 |          9/6 |            8/6 |
| 3 (23:15, val)  |      11/6 |          9/6 |            9/6 |
| 4 (23:22, test) |      11/4 |         11/4 |            8/4 |
| **Total**       | **31/19** |    **32/19** |      **26/19** |

Clean held-out numbers:

- Validation battle 3: classifier K 9/11, D 6/6.
- Test battle 4: classifier K 8/11, D 4/4.

## Key findings

1. **Deaths are effectively solved for this POV.** The classifier found 19/19
   deaths across all five battles. The 3 s merge is important: the countdown
   text changes every second and would otherwise be counted as multiple deaths.

2. **The kill ribbon does not appear for every kill.** There are 31 actual
   finishes, but the classifier finds 26 visible ribbon events. Some kills
   happen while the player is dead, off-camera, or in a sequence where the
   ribbon is immediately replaced.

3. **The template baseline over-counts quick ribbons.** Manual 10 fps inspection
   of two cases shows one continuous ribbon:

   - 1776.2 → 1781.2: one ribbon (“击倒了 コス!”), template split it into two.
   - 1962.2 → 1966.0: one ribbon, template split it into two.

   So template 32/31 is not “32 correct”; at least two are duplicate splits. The
   classifier’s conservative 26 is closer to the number of distinct visible
   ribbons.

4. **API totals are not enough to evaluate event-level accuracy.** We need
   manual event timestamps, a replay graph, or another signal. Count matching
   alone hides both misses and duplicates.

5. **The remaining gap needs a different signal, not a bigger ROI model.** The
   missing kills have no ribbon in the crop. Splatoon 3 has no kill-specific
   SFX: the hit marker fires on every hit and the death splash fires for any
   player death. Audio can propose death-event times, but it cannot distinguish
   a kill from an assist. The next step is the assist icon: no name, softer
   border, shown on the killed opponent.

## Suggested next iteration

1. **Audio-assisted candidate generation + visual attribution**
   - audio proposes death/hit times from the hit marker and death splash;
   - the visual classifier reads the ribbon (kill) or assist icon (assist);
   - audio never increments the kill count by itself.

2. **Closed-set OCR**
   - OCR only the name part of the ribbon;
   - match against the 8 names from the SplatNet battle JSON;
   - multi-frame voting.

3. **Ribbon instance separation**
   - check whether the kill feed ever stacks rows;
   - if yes, widen the ROI and use a small detector instead of a binary
     classifier;
   - track the ribbon’s left edge/x-position to split back-to-back kills.

4. **More labels**
   - the current model trains on only three battles;
   - add 10–20 battles, with manual event labels and hard negatives (special
     effects, map screen, result screen, other ribbons).

5. **Auto battle segmentation**
   - add GO / Finish classifiers so the pipeline no longer needs `playedTime` to
     define the battle window.
