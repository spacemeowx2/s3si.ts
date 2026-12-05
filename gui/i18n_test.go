package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

var i18nPlaceholder = regexp.MustCompile(`\{\{\s*(\w+)\s*\}\}`)

func placeholders(text string) []string {
	matches := i18nPlaceholder.FindAllStringSubmatch(text, -1)
	out := make([]string, 0, len(matches))
	for _, match := range matches {
		out = append(out, match[1])
	}
	slices.Sort(out)
	return out
}

// The live page and the Go backend share keys through tb(); a mojibake or a
// placeholder mismatch silently breaks Toast/dialog translations. Keep the
// three dictionaries structurally identical and ensure UTF-8 has no BOM.
func TestI18nDictionaries(t *testing.T) {
	langs := []string{"zh-CN", "en", "ja"}
	dicts := map[string]map[string]string{}
	for _, lang := range langs {
		path := filepath.Join("src", "i18n", lang+".json")
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.HasPrefix(data, []byte{0xEF, 0xBB, 0xBF}) {
			t.Fatalf("%s has a UTF-8 BOM", path)
		}
		var dict map[string]string
		if err := json.Unmarshal(data, &dict); err != nil {
			t.Fatalf("%s is not valid JSON: %v", path, err)
		}
		for key, value := range dict {
			if lang != "en" && strings.Contains(value, "?") {
				t.Fatalf("%s %s has an ASCII question mark, likely mojibake: %q", lang, key, value)
			}
			if lang == "en" &&
				(strings.HasPrefix(key, "live.") || strings.HasPrefix(key, "backend.live") || key == "log.liveOrtFirstStart") &&
				strings.Contains(value, "?") {
				t.Fatalf("%s %s has a question mark, likely a replaced symbol: %q", lang, key, value)
			}
		}
		dicts[lang] = dict
	}

	base := dicts["zh-CN"]
	for _, lang := range langs[1:] {
		dict := dicts[lang]
		if len(dict) != len(base) {
			t.Fatalf("%s has %d keys, zh-CN has %d", lang, len(dict), len(base))
		}
		for key, zh := range base {
			other, ok := dict[key]
			if !ok {
				t.Fatalf("%s is missing key %s", lang, key)
			}
			if !slices.Equal(placeholders(zh), placeholders(other)) {
				t.Fatalf("%s %s placeholders %v do not match zh-CN %v", lang, key, placeholders(other), placeholders(zh))
			}
		}
		for key := range dict {
			if _, ok := base[key]; !ok {
				t.Fatalf("%s has extra key %s", lang, key)
			}
		}
	}
}
