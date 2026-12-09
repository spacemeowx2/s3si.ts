// Regenerates gui/src/profiles/gameData.ts from public Splatoon 3 data.
//
//   cd gui && npm run generate:game-data
//
// Sources:
// - splatoon3.ink locale files (stages, rules, bosses), keyed by SplatNet IDs.
// - Leanny/splat3 game data + language files (weapon names), keyed by the
//   numeric weapon id after resolving the Japanese label to its codename.
//
// This script is intentionally not part of the build: it needs network access
// and only runs when the game adds new stages/weapons.

const LOCALES = ["zh-CN", "en-US", "ja-JP"] as const;
type Locale = (typeof LOCALES)[number];
type Short = "zh" | "en" | "ja";

const SHORT: Record<Locale, Short> = {
  "zh-CN": "zh",
  "en-US": "en",
  "ja-JP": "ja",
};

type GameNames = { zh: string; en: string; ja: string };
type LocaleFile = {
  stages?: Record<string, { name: string }>;
  rules?: Record<string, { name: string }>;
  bosses?: Record<string, { name: string }>;
};

const LOCALE_URL = (locale: Locale) => `https://splatoon3.ink/data/locale/${locale}.json`;
const SPLAT3_RAW = "https://raw.githubusercontent.com/Leanny/splat3/main/data";
const LANGUAGE_URL = (language: string) => `${SPLAT3_RAW}/language/${language}.json`;

async function fetchJSON<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return await response.json() as T;
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return (await response.text()).trim();
}

function mergeSection(
  files: Record<Locale, LocaleFile>,
  key: "stages" | "rules" | "bosses",
): Record<string, GameNames> {
  const ids = new Set<string>();
  for (const locale of LOCALES) {
    for (const id of Object.keys(files[locale][key] ?? {})) ids.add(id);
  }
  const out: Record<string, GameNames> = {};
  for (const id of [...ids].sort()) {
    if (!id || id === "undefined") continue;
    const names = {} as GameNames;
    for (const locale of LOCALES) {
      names[SHORT[locale]] = files[locale][key]?.[id]?.name ?? "";
    }
    for (const short of ["zh", "en", "ja"] as const) {
      if (!names[short]) names[short] = names.en || names.zh || names.ja || "";
    }
    if (Object.values(names).some(Boolean)) out[id] = names;
  }
  return out;
}

function languageTable(
  language: Record<string, Record<string, string>>,
  key: string,
): Record<string, string> {
  const table = language[key];
  if (!table) throw new Error(`missing language table ${key}`);
  return table;
}

const files = Object.fromEntries(
  await Promise.all(
    LOCALES.map(async (locale) => [locale, await fetchJSON<LocaleFile>(LOCALE_URL(locale))] as const),
  ),
) as Record<Locale, LocaleFile>;

const stages = mergeSection(files, "stages");
const rules = mergeSection(files, "rules");
const bosses = mergeSection(files, "bosses");

const version = await fetchText(`${SPLAT3_RAW}/mush/latest`);
const [weaponInfo, cn, en, jp] = await Promise.all([
  fetchJSON<Array<{ Id: number; Label: string }>>(
    `${SPLAT3_RAW}/mush/${version}/WeaponInfoMain.json`,
  ),
  fetchJSON<Record<string, Record<string, string>>>(LANGUAGE_URL("CNzh")),
  fetchJSON<Record<string, Record<string, string>>>(LANGUAGE_URL("USen")),
  fetchJSON<Record<string, Record<string, string>>>(LANGUAGE_URL("JPja")),
]);

const jpNames = languageTable(jp, "CommonMsg/Weapon/WeaponName_Main");
const cnNames = languageTable(cn, "CommonMsg/Weapon/WeaponName_Main");
const enNames = languageTable(en, "CommonMsg/Weapon/WeaponName_Main");
const codenameByLabel = new Map<string, string>();
for (const [codename, label] of Object.entries(jpNames)) {
  if (!codenameByLabel.has(label)) codenameByLabel.set(label, codename);
}

const weapons: Record<string, GameNames> = {};
for (const weapon of weaponInfo) {
  const codename = codenameByLabel.get(weapon.Label);
  if (!codename) continue;
  weapons[String(weapon.Id)] = {
    zh: cnNames[codename] ?? weapon.Label,
    en: enNames[codename] ?? weapon.Label,
    ja: jpNames[codename] ?? weapon.Label,
  };
}

const header = `// Generated from public Splatoon 3 data; do not edit by hand.
// Regenerate with: cd gui && npm run generate:game-data
//
// Sources:
// - Stages, rules, bosses: https://splatoon3.ink/data/locale/{zh-CN,en-US,ja-JP}.json
//   keyed by SplatNet IDs (base64 of "VsStage-<n>" / "VsRule-<n>" / "CoopEnemy-<n>").
// - Weapons: Leanny/splat3 WeaponInfoMain (v${version}) + CNzh/USen/JPja language
//   files; the numeric SplatNet weapon id maps through the Japanese label/codename.
//
// Keys are the stable IDs found in exported battle JSON, so the UI can show
// localized names even when the export was written in another language.
// Unknown IDs fall back to the name stored in the export.

export type GameNames = {
  zh: string;
  en: string;
  ja: string;
};

`;

function block(name: string, value: Record<string, GameNames>): string {
  return `export const ${name}: Record<string, GameNames> = ${
    JSON.stringify(value, null, 2)
  };\n\n`;
}

const output = header + block("STAGE_NAMES", stages) + block("RULE_NAMES", rules) +
  block("BOSS_NAMES", bosses) + block("WEAPON_NAMES", weapons);

const target = new URL("../src/profiles/gameData.ts", import.meta.url);
await Deno.writeTextFile(target, output);
console.log(
  `Wrote ${target.pathname}: ${Object.keys(stages).length} stages, ${
    Object.keys(rules).length
  } rules, ${Object.keys(bosses).length} bosses, ${Object.keys(weapons).length} weapons`,
);
