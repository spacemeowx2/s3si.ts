package main

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

func TestTitleBarInsetsPerPlatform(t *testing.T) {
	cases := []struct {
		name        string
		bar         ui.TitleBar
		left, right float32
	}{
		// macOS traffic lights at X=20, Y=16: mygo reports only Left (~74).
		{"darwin traffic lights on left", ui.TitleBar{Height: 44, Left: 74, Bottom: 28}, 92, 10},
		// Windows caption buttons: 3 × 46 DIP on the right, nothing on the left.
		{"windows minimize maximize close", ui.TitleBar{Height: 44, Right: 138, Bottom: 44}, 18, 148},
		{"windows close only", ui.TitleBar{Height: 44, Right: 46, Bottom: 44}, 18, 56},
		// Linux GTK measures the decoration layout; buttons can be on either side.
		{"linux buttons on right", ui.TitleBar{Height: 44, Right: 114, Bottom: 44}, 18, 124},
		{"linux buttons on both sides", ui.TitleBar{Height: 44, Left: 38, Right: 76, Bottom: 44}, 56, 86},
		// Full screen hides the controls, and the Tester reports a zero bar.
		{"no system controls", ui.TitleBar{}, 18, 10},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			left, right := titleBarInsets(tc.bar)
			if left != tc.left || right != tc.right {
				t.Fatalf("titleBarInsets(%+v) = (%v, %v), want (%v, %v)",
					tc.bar, left, right, tc.left, tc.right)
			}
		})
	}
}
