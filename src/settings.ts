import { App, PluginSettingTab, Setting, SettingDefinitionItem, requireApiVersion } from "obsidian";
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
	language: LanguageSetting;
}

export const DEFAULT_SETTINGS: ImageStudioSettings = {
	enableResize: true,
	showToolbar: true,
	snapStep: 10,
	minWidth: 48,
	defaultAlign: "left",
	showCaptions: true,
	dblClickZoom: false,
	language: "auto",
};

export class ImageStudioSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ImageStudioPlugin) {
		super(app, plugin);
	}

	// Obsidian 1.13+: declarative settings (rendered by Obsidian and searchable); display() is skipped.
	getSettingDefinitions(): SettingDefinitionItem[] {
		const d = DEFAULT_SETTINGS;
		return [
			{
				name: t("sLanguage"),
				desc: t("sLanguageDesc"),
				aliases: ["language", "语言", "語言", "言語", "언어", "idioma", "langue", "sprache", "язык"],
				control: { type: "dropdown", key: "language", defaultValue: d.language, options: languageOptions() },
			},
			{ name: t("sResize"), desc: t("sResizeDesc"), control: { type: "toggle", key: "enableResize", defaultValue: d.enableResize } },
			{ name: t("sToolbar"), desc: t("sToolbarDesc"), control: { type: "toggle", key: "showToolbar", defaultValue: d.showToolbar } },
			{
				name: t("sSnap"),
				desc: t("sSnapDesc"),
				control: { type: "slider", key: "snapStep", min: 1, max: 50, step: 1, defaultValue: d.snapStep },
			},
			{ name: t("sMin"), control: { type: "slider", key: "minWidth", min: 16, max: 200, step: 4, defaultValue: d.minWidth } },
			{
				name: t("sDefaultAlign"),
				desc: t("sDefaultAlignDesc"),
				control: {
					type: "dropdown",
					key: "defaultAlign",
					defaultValue: d.defaultAlign,
					options: { left: t("left"), center: t("center") },
				},
			},
			{ name: t("sCaptions"), desc: t("sCaptionsDesc"), control: { type: "toggle", key: "showCaptions", defaultValue: d.showCaptions } },
			{ name: t("sDblClick"), desc: t("sDblClickDesc"), control: { type: "toggle", key: "dblClickZoom", defaultValue: d.dblClickZoom } },
		];
	}

	// Obsidian 1.13+: persist through the plugin so images are re-laid out at once.
	async setControlValue(key: string, value: unknown): Promise<void> {
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = value;
		await this.plugin.saveSettings();
		// Re-render the page in the newly chosen language.
		// (setControlValue is only called by Obsidian 1.13+, but guard it for the declared minAppVersion.)
		if (key === "language" && requireApiVersion("1.13.0")) this.update();
	}

	// Obsidian < 1.13: the classic settings page (keep in sync with getSettingDefinitions).
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		const save = async () => {
			await this.plugin.saveSettings();
		};

		new Setting(containerEl)
			.setName(t("sLanguage"))
			.setDesc(t("sLanguageDesc"))
			.addDropdown((dd) => {
				for (const [value, label] of Object.entries(languageOptions())) dd.addOption(value, label);
				dd.setValue(s.language).onChange(async (v) => {
					s.language = v as LanguageSetting;
					await save();
					this.display(); // re-render in the new language
				});
			});

		new Setting(containerEl)
			.setName(t("sResize"))
			.setDesc(t("sResizeDesc"))
			.addToggle((tg) => tg.setValue(s.enableResize).onChange(async (v) => ((s.enableResize = v), await save())));

		new Setting(containerEl)
			.setName(t("sToolbar"))
			.setDesc(t("sToolbarDesc"))
			.addToggle((tg) => tg.setValue(s.showToolbar).onChange(async (v) => ((s.showToolbar = v), await save())));

		new Setting(containerEl)
			.setName(t("sSnap"))
			.setDesc(t("sSnapDesc"))
			.addSlider((sl) =>
				sl
					.setLimits(1, 50, 1)
					.setValue(s.snapStep)
					.onChange(async (v) => ((s.snapStep = v), await save())),
			);

		new Setting(containerEl).setName(t("sMin")).addSlider((sl) =>
			sl
				.setLimits(16, 200, 4)
				.setValue(s.minWidth)
				.onChange(async (v) => ((s.minWidth = v), await save())),
		);

		new Setting(containerEl)
			.setName(t("sDefaultAlign"))
			.setDesc(t("sDefaultAlignDesc"))
			.addDropdown((dd) =>
				dd
					.addOption("left", t("left"))
					.addOption("center", t("center"))
					.setValue(s.defaultAlign)
					.onChange(async (v) => ((s.defaultAlign = v as "left" | "center"), await save())),
			);

		new Setting(containerEl)
			.setName(t("sCaptions"))
			.setDesc(t("sCaptionsDesc"))
			.addToggle((tg) => tg.setValue(s.showCaptions).onChange(async (v) => ((s.showCaptions = v), await save())));

		new Setting(containerEl)
			.setName(t("sDblClick"))
			.setDesc(t("sDblClickDesc"))
			.addToggle((tg) => tg.setValue(s.dblClickZoom).onChange(async (v) => ((s.dblClickZoom = v), await save())));
	}
}

/** "Same as Obsidian" first, then every language by its own name. */
function languageOptions(): Record<string, string> {
	return { auto: t("langAuto"), ...LANGUAGES };
}
