import { useCallback, useSyncExternalStore } from "react";
import en from "./en.json";
import ja from "./ja.json";
import zhCN from "./zh-CN.json";

export type Language = "zh-CN" | "ja" | "en";
export type LanguagePreference = Language | "system";

const dictionaries: Record<Language, Record<string, string>> = {
  "zh-CN": zhCN,
  ja,
  en,
};

export type TKey = keyof typeof zhCN;

export const LANGUAGES: Array<{
  value: LanguagePreference;
  label?: string;
  labelKey?: TKey;
}> = [
  { value: "system", labelKey: "update.languageSystem" },
  { value: "zh-CN", label: "简体中文" },
  { value: "ja", label: "日本語" },
  { value: "en", label: "English" },
];
export type TVars = Record<string, string | number>;
export type TFunction = (key: TKey, vars?: TVars) => string;

const localeByLanguage: Record<Language, string> = {
  "zh-CN": "zh-CN",
  ja: "ja-JP",
  en: "en-US",
};

export function isLanguage(value: unknown): value is Language {
  return value === "zh-CN" || value === "ja" || value === "en";
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === "system" || isLanguage(value);
}

export function uiLocale(language: Language): string {
  return localeByLanguage[language];
}

function detectLanguage(): Language {
  const tag = typeof navigator === "undefined" ? "" : navigator.language;
  const lower = tag.toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("ja")) return "ja";
  if (lower.startsWith("en")) return "en";
  return "en";
}

let currentLanguage: Language = detectLanguage();
const listeners = new Set<() => void>();

function applyDocumentLanguage(language: Language) {
  if (typeof document === "undefined") return;
  document.documentElement.lang = localeByLanguage[language];
}

applyDocumentLanguage(currentLanguage);

export function getLanguage(): Language {
  return currentLanguage;
}

export function setLanguage(language: Language) {
  if (language === currentLanguage) {
    applyDocumentLanguage(language);
    return;
  }
  currentLanguage = language;
  applyDocumentLanguage(language);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function interpolate(text: string, vars?: TVars): string {
  if (!vars) return text;
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name: string) =>
    vars[name] === undefined ? match : String(vars[name]),
  );
}

export function translate(language: Language, key: TKey, vars?: TVars): string {
  const text =
    dictionaries[language]?.[key] ?? dictionaries.en[key] ?? dictionaries["zh-CN"][key] ?? key;
  return interpolate(text, vars);
}

// Backend messages are written as Chinese sentences in Go. The dictionaries
// carry the same sentences (with {{placeholders}}) under backend./setup./log.
// Build exact and regex lookups from them so new Go messages only need a
// dictionary entry, not a code change here.
const backendPrefixes = ["backend.", "setup.", "validation.", "log."];
const backendExact = new Map<string, TKey>();
const backendRules: Array<{
  key: TKey;
  regex: RegExp;
  names: string[];
}> = [];

for (const [key, template] of Object.entries(zhCN) as Array<[TKey, string]>) {
  if (!backendPrefixes.some((prefix) => key.startsWith(prefix))) continue;
  const names: string[] = [];
  let pattern = "";
  let last = 0;
  for (const match of template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
    const index = match.index ?? 0;
    names.push(match[1] ?? "");
    pattern += template.slice(last, index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    pattern += "(.+?)";
    last = index + match[0].length;
  }
  pattern += template.slice(last).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (names.length === 0) {
    backendExact.set(template, key);
  } else {
    backendRules.push({ key, regex: new RegExp(`^${pattern}$`), names });
  }
}
backendRules.sort((a, b) => b.regex.source.length - a.regex.source.length);

function translateBackend(language: Language, message: string): string {
  const text = message.trim();
  if (!text) return message;
  const exact = backendExact.get(text);
  if (exact) return translate(language, exact);
  for (const rule of backendRules) {
    const match = text.match(rule.regex);
    if (!match) continue;
    const vars: TVars = {};
    rule.names.forEach((name, index) => {
      vars[name] = match[index + 1] ?? "";
    });
    return translate(language, rule.key, vars);
  }
  return message;
}

export function translateErrorMessage(language: Language, message: string): string {
  return translateBackend(language, message);
}

// Module-level helpers for the many small render/format functions in the
// app. App subscribes with useI18n, so a language change re-renders the tree
// and these read the new language.
export function t(key: TKey, vars?: TVars): string {
  return translate(getLanguage(), key, vars);
}

export function tp(base: string, count: number, vars?: TVars): string {
  return translate(getLanguage(), `${base}.${count === 1 ? "one" : "other"}` as TKey, {
    count,
    ...vars,
  });
}

export function tb(message: string): string {
  return translateBackend(getLanguage(), message);
}

export function useI18n() {
  const language = useSyncExternalStore(subscribe, getLanguage, getLanguage);
  const t = useCallback<TFunction>(
    (key, vars) => translate(language, key, vars),
    [language],
  );
  const tp = useCallback(
    (base: string, count: number, vars?: TVars) =>
      translate(language, `${base}.${count === 1 ? "one" : "other"}` as TKey, {
        count,
        ...vars,
      }),
    [language],
  );
  const tb = useCallback(
    (message: string) => translateBackend(language, message),
    [language],
  );
  return {
    language,
    locale: uiLocale(language),
    t,
    tp,
    tb,
  };
}

export type I18n = ReturnType<typeof useI18n>;
