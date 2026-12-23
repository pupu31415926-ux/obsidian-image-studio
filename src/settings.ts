import { App, PluginSettingTab, Setting, type SettingDefinitionControl, type SettingDefinitionItem, requireApiVersion } from "obsidian";
import type { OutputFormatSetting } from "./edit-image";
import type { EditorPrefs } from "./editor";
import { LANGUAGES, LanguageSetting, t } from "./i18n";
import type ImageStudioPlugin from "./main";

export interface ImageStudioSettings {
	enableResize: boolean;
	showToolbar: boolean;
	snapStep: number;
	minWidth: number;
	defaultAlign: "left" | "center";
	showCaptions: boolean;
	dblClickZoom: boolean;
	/** Text wrap: space between a floated image and the text beside it (px) */
	wrapGapX: number;
	/** Text wrap: space between a floated image and the text below it (px) */
	wrapGapY: number;
	language: LanguageSetting;
	/** PicGo / PicList server that uploads edited online images */
	picgoServer: string;
	/** Format of edited images */
	outputFormat: OutputFormatSetting;
	/** JPEG / WebP quality, 10–100 */
	outputQuality: number;
	/** Longest side of edited images in px ("0" = keep the size) */
	maxEdge: string;
	/** Show a notice in place of online pictures that fail to load */
	showBroken: boolean;
	/** Last tool, color and size used in the image editor */
	editorPrefs: EditorPrefs | null;
}

export const DEFAULT_SETTINGS: ImageStudioSettings = {
	enableResize: true,
	showToolbar: true,
	snapStep: 10,
	minWidth: 48,
	defaultAlign: "left",
	showCaptions: true,
	dblClickZoom: false,
	wrapGapX: 20,
	wrapGapY: 8,
	language: "auto",
	picgoServer: "http://127.0.0.1:36677/upload",
	outputFormat: "keep",
	outputQuality: 92,
	maxEdge: "0",
	showBroken: true,
	editorPrefs: null,
};

/** Saved settings, completed with the defaults; a value of the wrong type (a damaged data.json) is not used. */
export function cleanSettings(saved: unknown): ImageStudioSettings {
	const out = { ...DEFAULT_SETTINGS } as unknown as Record<string, unknown>;
	for (const [key, value] of Object.entries((saved ?? {}) as Record<string, unknown>)) {
		const standard = out[key];
		if (key === "editorPrefs") out[key] = value && typeof value === "object" ? value : null;
		else if (standard === undefined || typeof value === typeof standard) out[key] = value;
	}
	return out as unknown as ImageStudioSettings;
}

const MAX_EDGES = ["1280", "1600", "1920", "2048", "2560", "3840"];

type Control = SettingDefinitionControl<keyof ImageStudioSettings>;

/** The settings page, described once for both the declarative (1.13+) and the classic way of showing it. */
function sections(): Array<{ heading?: string; items: Control[] }> {
	const d = DEFAULT_SETTINGS;
	const toggle = (key: keyof ImageStudioSettings, name: string, desc: string): Control => ({
		name,
		desc,
		control: { type: "toggle", key, defaultValue: d[key] as boolean },
	});
	const slider = (key: keyof ImageStudioSettings, name: string, desc: string | undefined, min: number, max: number, step: number): Control => ({
		name,
		desc,
		control: { type: "slider", key, min, max, step, defaultValue: d[key] as number },
	});
	const dropdown = (key: keyof ImageStudioSettings, name: string, desc: string, options: Record<string, string>, aliases?: string[]): Control => ({
		name,
		desc,
		aliases,
		control: { type: "dropdown", key, defaultValue: d[key] as string, options },
	});
	return [
		{
			items: [
				dropdown("language", t("sLanguage"), t("sLanguageDesc"), languageOptions(), [
					"language",
					"语言",
					"語言",
					"言語",
					"언어",
					"idioma",
					"langue",
					"sprache",
					"язык",
				]),
			],
		},
		{
			heading: t("gControls"),
			items: [
				toggle("enableResize", t("sResize"), t("sResizeDesc")),
				toggle("showToolbar", t("sToolbar"), t("sToolbarDesc")),
				slider("snapStep", t("sSnap"), t("sSnapDesc"), 1, 50, 1),
				slider("minWidth", t("sMin"), undefined, 16, 200, 4),
				toggle("dblClickZoom", t("sDblClick"), t("sDblClickDesc")),
			],
		},
		{
			heading: t("gLayout"),
			items: [
				dropdown("defaultAlign", t("sDefaultAlign"), t("sDefaultAlignDesc"), { left: t("left"), center: t("center") }),
				toggle("showCaptions", t("sCaptions"), t("sCaptionsDesc")),
				slider("wrapGapX", t("sWrapGapX"), t("sWrapGapXDesc"), 0, 80, 2),
				slider("wrapGapY", t("sWrapGapY"), t("sWrapGapYDesc"), 0, 60, 2),
			],
		},
		{
			heading: t("gEditor"),
			items: [
				toggle("showBroken", t("sBroken"), t("sBrokenDesc")),
				{
					name: t("sPicgo"),
					desc: t("sPicgoDesc"),
					control: { type: "text", key: "picgoServer", defaultValue: d.picgoServer, placeholder: d.picgoServer },
				},
				dropdown("outputFormat", t("sFormat"), t("sFormatDesc"), formatOptions()),
				slider("outputQuality", t("sQuality"), t("sQualityDesc"), 50, 100, 1),
				dropdown("maxEdge", t("sMaxEdge"), t("sMaxEdgeDesc"), maxEdgeOptions()),
			],
		},
	];
}

export class ImageStudioSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ImageStudioPlugin) {
		super(app, plugin);
	}

	// Obsidian 1.13+: declarative settings (rendered by Obsidian and searchable); display() is skipped.
	getSettingDefinitions(): SettingDefinitionItem[] {
		return sections().flatMap(({ heading, items }): SettingDefinitionItem[] => (heading ? [{ type: "group", heading, items }] : items));
	}

	/** Every change comes through here: store it through the plugin, so images are re-laid out at once. */
	async setControlValue(key: string, value: unknown): Promise<void> {
		let v = value;
		// an emptied address means the standard one
		if (key === "picgoServer") v = (typeof value === "string" && value.trim()) || DEFAULT_SETTINGS.picgoServer;
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = v;
		await this.plugin.saveSettings();
		if (key !== "language") return;
		// show the page in the new language
		if (requireApiVersion("1.13.0")) this.update();
		else this.showClassic();
	}

	// Obsidian < 1.13: the classic settings page, built from the same description.
	display(): void {
		this.showClassic();
	}

	private showClassic(): void {
		const { containerEl } = this;
		containerEl.empty();
		for (const { heading, items } of sections()) {
			if (heading) new Setting(containerEl).setName(heading).setHeading();
			for (const item of items) this.classic(new Setting(containerEl).setName(item.name), item);
		}
	}

	private classic(setting: Setting, item: Control): void {
		if (item.desc) setting.setDesc(item.desc);
		const c = item.control;
		const value = this.plugin.settings[c.key];
		const change = (v: unknown) => void this.setControlValue(c.key, v);
		switch (c.type) {
			case "toggle":
				setting.addToggle((tg) => tg.setValue(value as boolean).onChange(change));
				break;
			case "slider":
				setting.addSlider((sl) => sl.setLimits(c.min, c.max, c.step).setValue(value as number).onChange(change));
				break;
			case "text":
				setting.addText((tx) =>
					tx
						.setPlaceholder(c.placeholder ?? "")
						.setValue(value as string)
						.onChange(change),
				);
				break;
			case "dropdown":
				setting.addDropdown((dd) => {
					for (const [v, label] of Object.entries(c.options)) dd.addOption(v, label);
					dd.setValue(value as string).onChange(change);
				});
				break;
		}
	}
}

function formatOptions(): Record<string, string> {
	return { keep: t("fmtKeep"), png: "PNG", jpeg: "JPEG", webp: "WebP" };
}

function maxEdgeOptions(): Record<string, string> {
	const out: Record<string, string> = { "0": t("maxEdgeNone") };
	for (const v of MAX_EDGES) out[v] = `${v} px`;
	return out;
}

/** "Same as Obsidian" first, then every language by its own name. */
function languageOptions(): Record<string, string> {
	return { auto: t("langAuto"), ...LANGUAGES };
}
