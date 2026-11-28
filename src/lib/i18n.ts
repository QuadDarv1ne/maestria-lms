import type { Locale } from "./store";
import { useAppStore } from "./store";
import ruLocale from "./locales/ru.json";
import enLocale from "./locales/en.json";
import zhLocale from "./locales/zh.json";

const translationCache: Record<Locale, Record<string, string>> = {
  ru: ruLocale as Record<string, string>,
  en: enLocale as Record<string, string>,
  zh: zhLocale as Record<string, string>,
};

const ALPHANUMERIC_RE = /^[a-zA-Z0-9.\-_]+$/;

/**
 * Validate a translation key: only allow safe characters (alphanumeric, dots, dashes, underscores).
 * Prevents prototype-pollution-style attacks via keys like "__proto__" or "constructor".
 */
function safeKey(key: string): string | null {
  if (typeof key !== "string" || !key.length) return null;
  // Reject keys that look like prototype injection
  if (key.includes("__") || key === "constructor" || key === "prototype") return null;
  return ALPHANUMERIC_RE.test(key) ? key : null;
}

export function t(key: string, locale?: Locale): string {
  const validated = safeKey(key);
  if (!validated) return key;

  const loc = locale || "ru";
  const dict = translationCache[loc];
  if (dict) return dict[validated] ?? validated;
  if (loc !== "ru") {
    const ruDict = translationCache["ru"];
    if (ruDict) return ruDict[validated] ?? validated;
  }
  return validated;
}

/**
 * ICU plural support: processes `{var, plural, one {..} few {..} many {..} other {..}}`
 * inside a translation string and replaces the variable with the numeric value.
 *
 * Example: tPlural("courseEditor.coursesCount", 3, "ru") → "3 курса"
 */
export function tPlural(
  key: string,
  count: number,
  locale?: Locale,
): string {
  const raw = t(key, locale);
  // Match {var, plural, ...}
  const marker = /\{(\w+),\s*plural,/;
  const m = marker.exec(raw);
  if (!m) return raw; // no plural, return as-is (caller can replace {var} manually)

  const varName = m[1];
  const start = m.index;

  // Find matching closing brace by counting depth
  let depth = 0;
  let i = start;
  for (; i < raw.length; i++) {
    if (raw[i] === "{") depth++;
    else if (raw[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }

  const full = raw.slice(start, i + 1);
  const inner = full.slice(full.indexOf("plural,") + "plural,".length, -1);

  // Parse categories: one {..} few {..} many {..} other {..}
  const categories: Record<string, string> = {};
  const catRe = /(zero|one|two|few|many|other)\s*\{([^{}]*)\}/g;
  let cm;
  while ((cm = catRe.exec(inner))) categories[cm[1]] = cm[2];

  // Select category using Intl.PluralRules
  const loc = locale || "ru";
  const rule = new Intl.PluralRules(loc).select(count);
  const chosen = (categories[rule] ?? categories.other ?? "").replace(/#/g, String(count));

  // Replace the ICU block with the chosen category, then substitute the
  // variable everywhere (some locales place `{count}` before the block).
  const merged = raw.slice(0, start) + chosen + raw.slice(i + 1);
  return merged.replaceAll(`{${varName}}`, String(count));
}

export function useLocale() {
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);

  return { locale, setLocale };
}
