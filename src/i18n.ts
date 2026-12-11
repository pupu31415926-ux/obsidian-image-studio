import { getLanguage } from "obsidian";
import { de } from "./locales/de";
import { en, type Key } from "./locales/en";
import { es } from "./locales/es";
import { fr } from "./locales/fr";
import { ja } from "./locales/ja";
import { ko } from "./locales/ko";
import { pt } from "./locales/pt";
import { ru } from "./locales/ru";
import { zhCN } from "./locales/zh-cn";
import { zhTW } from "./locales/zh-tw";

/** Interface languages, listed by their own names in the settings dropdown. */
export const LANGUAGES = {
	en: "English",
	"zh-CN": "简体中文",
	"zh-TW": "繁體中文",
	ja: "日本語",
	ko: "한국어",
	es: "Español",
	fr: "Français",
	de: "Deutsch",
	ru: "Русский",
	pt: "Português",
} as const;

export type Language = keyof typeof LANGUAGES;
export type LanguageSetting = "auto" | Language;

const DICTS: Record<Language, Record<Key, string>> = {
	en,
	"zh-CN": zhCN,
	"zh-TW": zhTW,
	ja,
	ko,
	es,
	fr,
	de,
	ru,
	pt,
};

let chosen: LanguageSetting = "auto";

/** Set from the plugin's "Language" setting. */
export function setLanguage(setting: string | undefined): void {
	chosen = setting && (setting === "auto" || setting in DICTS) ? (setting as LanguageSetting) : "auto";
}

/** Obsidian's own interface language, mapped to one we have (English otherwise). */
export function obsidianLanguage(): Language {
	const raw = (getLanguage() || "en").toLowerCase();
	if (raw.startsWith("zh")) return /tw|hk|mo|hant/.test(raw) ? "zh-TW" : "zh-CN";
	const two = raw.slice(0, 2);
	return (two in DICTS ? two : "en") as Language;
}

export function currentLanguage(): Language {
	return chosen === "auto" ? obsidianLanguage() : chosen;
}

export function t(key: Key): string {
	return DICTS[currentLanguage()][key] ?? en[key];
}

/** Translated text with `{msg}` filled in. */
export function tf(key: Key, msg: string): string {
	return t(key).replace("{msg}", msg);
}
