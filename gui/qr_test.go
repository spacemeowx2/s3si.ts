package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"
)

// The matrices below come from the reference qrcode encoder (ISO/IEC 18004)
// for the same byte-mode, EC level M payloads and mask 2, so the port keeps
// producing standards-compliant codes regardless of which mask wins.
func TestQRMatchesReferenceMatrices(t *testing.T) {
	cases := []struct {
		text string
		size int
		hash string
	}{
		{"http://192.168.1.23:8765/companion?t=ABCD2345", 33, "a908e6f99be33228b3055918a66d9577ea9195e191b9b575a152e6878c6da3f2"},
		{"http://10.0.0.5:8765/companion?t=Zx9Qwe12", 29, "e9104b556f2e320e5b6c92e03701e92b44607aefe6c9eca87255ce29407722b3"},
		{strings.Repeat("x", 100), 41, "afcc1699fad47e0e30628d4ce53c36c1e2db6ae512c4d89d7cffdce368599a39"},
	}
	for _, tc := range cases {
		matrix, err := qrEncodeWithMask(tc.text, 2)
		if err != nil {
			t.Fatalf("%q: %v", tc.text, err)
		}
		if len(matrix) != tc.size {
			t.Fatalf("%q: size %d, want %d", tc.text, len(matrix), tc.size)
		}
		var bits strings.Builder
		for _, row := range matrix {
			for _, dark := range row {
				if dark {
					bits.WriteByte('1')
				} else {
					bits.WriteByte('0')
				}
			}
		}
		sum := sha256.Sum256([]byte(bits.String()))
		if got := hex.EncodeToString(sum[:]); got != tc.hash {
			t.Fatalf("%q: hash %s, want %s", tc.text, got, tc.hash)
		}
	}
}

func TestQRRejectsOversizedPayload(t *testing.T) {
	if _, err := qrEncode(strings.Repeat("x", 220)); err == nil {
		t.Fatal("expected a payload too large error")
	}
}
