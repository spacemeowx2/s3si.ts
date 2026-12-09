package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// The three interface dictionaries are shared by the native UI and the Go
// backend messages it shows. They stay plain JSON so translators can edit
// them without touching Go.
//
//go:embed i18n/*.json
var i18nFiles embed.FS

var i18nLanguages = []string{LanguageZhCN, LanguageEn, LanguageJa}

// languageLabel is what the language menu shows for a preference.
var languageLabel = map[string]string{
	LanguageSystem: "system",
	LanguageZhCN:   "简体中文",
	LanguageJa:     "日本語",
	LanguageEn:     "English",
}

type backendRule struct {
	key string
	re  *regexp.Regexp
}

type translation struct {
	dict  map[string]string
	exact map[string]string
	rules []backendRule
}

var (
	i18nOnce sync.Once
	i18nDict map[string]*translation
)

var i18nPlaceholderRe = regexp.MustCompile(`\{\{\s*(\w+)\s*\}\}`)

// initI18n parses the embedded dictionaries once. The app may run without
// them only if the build forgot them, in which case keys fall back to
// themselves rather than failing the UI.
func initI18n() {
	i18nOnce.Do(func() {
		i18nDict = map[string]*translation{}
		for _, lang := range i18nLanguages {
			data, err := i18nFiles.ReadFile("i18n/" + lang + ".json")
			if err != nil {
				continue
			}
			dict := map[string]string{}
			if err := json.Unmarshal(data, &dict); err != nil {
				continue
			}
			i18nDict[lang] = newTranslation(dict)
		}
	})
}

func newTranslation(dict map[string]string) *translation {
	t := &translation{dict: dict, exact: map[string]string{}}
	for key, template := range dict {
		if !strings.HasPrefix(key, "backend.") &&
			!strings.HasPrefix(key, "setup.") &&
			!strings.HasPrefix(key, "validation.") &&
			!strings.HasPrefix(key, "log.") {
			continue
		}
		if !i18nPlaceholderRe.MatchString(template) {
			t.exact[template] = key
			continue
		}
		var pattern strings.Builder
		pattern.WriteString("^")
		last := 0
		for _, loc := range i18nPlaceholderRe.FindAllStringSubmatchIndex(template, -1) {
			pattern.WriteString(regexp.QuoteMeta(template[last:loc[0]]))
			pattern.WriteString("(.+?)")
			last = loc[1]
		}
		pattern.WriteString(regexp.QuoteMeta(template[last:]))
		pattern.WriteString("$")
		if re, err := regexp.Compile(pattern.String()); err == nil {
			t.rules = append(t.rules, backendRule{key: key, re: re})
		}
	}
	sort.SliceStable(t.rules, func(i, j int) bool {
		return len(t.rules[i].re.String()) > len(t.rules[j].re.String())
	})
	return t
}

func translationFor(lang string) *translation {
	initI18n()
	if t := i18nDict[lang]; t != nil {
		return t
	}
	if t := i18nDict[LanguageEn]; t != nil {
		return t
	}
	return i18nDict[LanguageZhCN]
}

// T translates a UI key. Values in vars fill {{name}} placeholders.
func T(lang, key string, vars map[string]any) string {
	tr := translationFor(lang)
	if tr == nil {
		return key
	}
	text, ok := tr.dict[key]
	if !ok {
		if en := i18nDict[LanguageEn]; en != nil {
			if v, found := en.dict[key]; found {
				text = v
			}
		}
		if text == "" {
			if zh := i18nDict[LanguageZhCN]; zh != nil {
				text = zh.dict[key]
			}
		}
	}
	if text == "" {
		return key
	}
	if len(vars) == 0 {
		return text
	}
	return i18nPlaceholderRe.ReplaceAllStringFunc(text, func(match string) string {
		name := i18nPlaceholderRe.FindStringSubmatch(match)[1]
		if value, ok := vars[name]; ok {
			return fmt.Sprint(value)
		}
		return match
	})
}

// TP translates a counted key into its .one or .other variant.
func TP(lang, base string, count int, vars map[string]any) string {
	if vars == nil {
		vars = map[string]any{}
	}
	vars["count"] = count
	if count == 1 {
		return T(lang, base+".one", vars)
	}
	return T(lang, base+".other", vars)
}

// TB translates a Chinese backend message through the backend.* dictionary
// rules, the same way the web frontend used to. A message with no matching
// key is shown as it is.
func TB(lang, message string) string {
	text := strings.TrimSpace(message)
	if text == "" {
		return message
	}
	initI18n()
	tr := i18nDict[LanguageZhCN]
	if tr == nil {
		return message
	}
	if key, ok := tr.exact[text]; ok {
		return T(lang, key, nil)
	}
	for _, rule := range tr.rules {
		match := rule.re.FindStringSubmatch(text)
		if match == nil {
			continue
		}
		vars := map[string]any{}
		names := i18nPlaceholderRe.FindAllStringSubmatch(tr.dict[rule.key], -1)
		for i, name := range names {
			if i+1 < len(match) {
				vars[name[1]] = match[i+1]
			}
		}
		return T(lang, rule.key, vars)
	}
	return message
}

// isLanguage reports whether a resolved interface language is one the
// dictionaries carry.
func isLanguage(value string) bool {
	return value == LanguageZhCN || value == LanguageJa || value == LanguageEn
}

// isLanguagePreference reports whether a stored preference is valid.
func isLanguagePreference(value string) bool {
	return value == LanguageSystem || isLanguage(value)
}
