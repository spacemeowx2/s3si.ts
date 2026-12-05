"""Screen geometry for the 1920x1080 Splatoon 3 HUD.

Coordinates are stored in the reference 1920x1080 space and scaled to the actual
frame, so a 1280x720 capture or a letterboxed canvas maps to the same UI
elements.  Regions are generous: the module locates the white text line inside
the box instead of trusting the exact pixel position.
"""

from __future__ import annotations

from dataclasses import dataclass

REF_WIDTH = 1920
REF_HEIGHT = 1080


@dataclass(frozen=True)
class Box:
    x1: int
    y1: int
    x2: int
    y2: int

    def scaled(self, width: int, height: int) -> tuple[int, int, int, int]:
        sx = width / REF_WIDTH
        sy = height / REF_HEIGHT
        return (
            int(round(self.x1 * sx)),
            int(round(self.y1 * sy)),
            int(round(self.x2 * sx)),
            int(round(self.y2 * sy)),
        )

    @property
    def width(self) -> int:
        return self.x2 - self.x1

    @property
    def height(self) -> int:
        return self.y2 - self.y1


# Top HUD battle timer (dark plate behind the white m:ss digits).
TIMER = Box(878, 34, 1048, 104)

# Bottom-right respawn countdown ("离复活还剩 04 秒").
RESPAWN = Box(1570, 952, 1905, 1042)

# Centre-screen death message (one or two lines).
DEATH = Box(745, 285, 1175, 515)

# Bottom-centre kill feed bar.  Up to three rows stack here.
KILLFEED = Box(686, 960, 1285, 1052)

# Kill feed text starts to the right of the skull/weapon icon block.
KILLFEED_ICONS = Box(690, 960, 862, 1052)
KILLFEED_TEXT = Box(855, 960, 1285, 1052)

# Result judgement (turf / objective) screen.
JUDGEMENT_OUTCOME = Box(0, 0, 430, 215)
JUDGEMENT_LEFT = Box(20, 795, 560, 1075)
JUDGEMENT_RIGHT = Box(1350, 785, 1915, 1075)

# Detailed result table (8 players), when the player opens it.
RESULT_PANEL = Box(760, 320, 1875, 1040)
RESULT_NAME_COL = Box(1124, 370, 1335, 1025)
RESULT_POINTS_COL = Box(1325, 370, 1475, 1025)
RESULT_STATS_COL = Box(1460, 370, 1870, 1025)

# Player banner cards (result animation).  The whole frame is useful for
# locating the four plates; a caller can also pass an explicit crop.
BANNER_STRIP = Box(100, 700, 1820, 1050)
