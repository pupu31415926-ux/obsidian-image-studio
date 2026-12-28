import { setIcon } from "obsidian";
import { type Key, t } from "../i18n";

export type Tool = "select" | "crop" | "arrow" | "rect" | "ellipse" | "pen" | "highlighter" | "text" | "step" | "mosaic";
export type MosaicMode = "rect" | "brush";

/** Tools in toolbar order, with their icons (names differ between Obsidian versions: the first that exists is used). */
const TOOLS: Array<[tool: Tool, icons: string[], label: Key]> = [
	["select", ["mouse-pointer-2", "mouse-pointer"], "toolSelect"],
	["crop", ["crop"], "toolCrop"],
	["arrow", ["move-up-right", "arrow-up-right"], "toolArrow"],
	["rect", ["square"], "toolRect"],
	["ellipse", ["circle"], "toolEllipse"],
	["pen", ["pencil", "pen"], "toolPen"],
	["highlighter", ["highlighter", "nis-highlighter"], "toolHighlighter"],
	["text", ["type"], "toolText"],
	["step", ["nis-step"], "toolStep"],
	["mosaic", ["nis-mosaic"], "toolMosaic"],
];
export const isTool = (name: string): name is Tool => TOOLS.some(([tool]) => tool === name);

export const COLORS = ["#e03131", "#f08c00", "#fab005", "#2f9e44", "#1c7ed6", "#000000", "#ffffff"];
export const SIZE_LEVELS = [0.5, 1, 2];

/** Icons drawn by the plugin (registered with addIcon on load), so they never depend on Obsidian's icon set. */
export const EDITOR_ICONS: Record<string, string> = {
	"nis-mosaic":
		'<rect x="10" y="10" width="80" height="80" rx="8" fill="none" stroke="currentColor" stroke-width="8"/>' +
		'<path d="M10 37h80M10 63h80M37 10v80M63 10v80" fill="none" stroke="currentColor" stroke-width="6"/>' +
		'<path d="M14 14h23v23H14zM63 14h23v23H63zM37 37h26v26H37zM14 63h23v23H14zM63 63h23v23H63z" fill="currentColor" opacity="0.55"/>',
	"nis-step":
		'<circle cx="50" cy="50" r="38" fill="none" stroke="currentColor" stroke-width="8"/>' +
		'<path d="M44 34l10-6v46" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>',
	"nis-text-bg":
		'<rect x="8" y="18" width="84" height="64" rx="12" fill="currentColor" opacity="0.35"/>' +
		'<path d="M30 36h40M50 36v32" fill="none" stroke="currentColor" stroke-width="9" stroke-linecap="round"/>',
	"nis-highlighter":
		'<path d="M58 14l28 28-34 34H24V48z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round"/>' +
		'<path d="M14 88h72" stroke="currentColor" stroke-width="10" stroke-linecap="round" opacity="0.5"/>',
};

/** What the buttons do. */
export interface Actions {
	tool(tool: Tool): void;
	color(color: string): void;
	size(level: number): void;
	mosaic(mode: MosaicMode): void;
	textBackground(): void;
	ratio(key: string): void;
	cancelCrop(): void;
	applyCrop(): void;
	rotate(clockwise: boolean): void;
	flip(): void;
	undo(): void;
	redo(): void;
	zoom(factor: number): void;
	zoomActual(): void;
	zoomFit(): void;
	copy(): void;
	cancel(): void;
	save(): void;
}

/** What the buttons show. */
export interface ControlState {
	tool: Tool;
	color: string;
	size: number;
	mosaic: MosaicMode;
	textBackground: boolean;
	/** text options are of use: the text tool, or a selected text */
	hasText: boolean;
	/** color is of no use (mosaic) */
	noColor: boolean;
	canUndo: boolean;
	canRedo: boolean;
}

function setFirstIcon(el: HTMLElement, names: string[]): void {
	for (const name of names) {
		setIcon(el, name);
		if (el.querySelector("svg")) return;
	}
}

function press(b: HTMLElement, on: boolean): void {
	b.toggleClass("is-active", on);
	b.setAttr("aria-pressed", String(on));
}

/** The editor's toolbar and footer. */
export class EditorControls {
	private tools = new Map<Tool, HTMLElement>();
	private colors: HTMLElement[] = [];
	private sizes: HTMLElement[] = [];
	private modes = new Map<MosaicMode, HTMLElement>();
	private ratios = new Map<string, HTMLElement>();
	private groups: Record<"color" | "size" | "mosaic" | "text" | "crop", HTMLElement>;
	private textBg: HTMLElement;
	private cropSize: HTMLElement;
	private undo: HTMLElement;
	private redo: HTMLElement;
	private status: HTMLElement;
	private info: HTMLElement;
	private zoomLabel: HTMLElement;
	private saveBtn: HTMLButtonElement;
	private insteadBtn: HTMLButtonElement;
	private instead: (() => void) | null = null;

	constructor(bar: HTMLElement, footer: HTMLElement, act: Actions) {
		const group = (cls: string) => bar.createDiv({ cls: `nis-ed-group ${cls}` });
		const button = (parent: HTMLElement, icons: string[], label: string, fn: () => void) => {
			const b = parent.createEl("button", { cls: "nis-ed-btn clickable-icon", attr: { "aria-label": label } });
			setFirstIcon(b, icons);
			b.addEventListener("click", (e) => {
				e.preventDefault();
				fn();
			});
			return b;
		};

		const tools = group("nis-ed-tools");
		for (const [tool, icons, label] of TOOLS) this.tools.set(tool, button(tools, icons, t(label), () => act.tool(tool)));

		const colors = group("nis-ed-colors");
		for (const c of COLORS) {
			const b = colors.createEl("button", { cls: "nis-ed-swatch", attr: { "aria-label": `${t("color")} ${c}` } });
			// the color sits on an inner element: themes style <button> backgrounds with high specificity
			b.createSpan({ cls: "nis-ed-swatch-color" }).setCssProps({ "--nis-swatch": c });
			b.addEventListener("click", () => act.color(c));
			this.colors.push(b);
		}

		const sizes = group("nis-ed-sizes");
		[t("sizeThin"), t("sizeMedium"), t("sizeThick")].forEach((label, i) => {
			const b = sizes.createEl("button", { cls: "nis-ed-size", attr: { "aria-label": label } });
			b.createSpan({ cls: `nis-ed-dot nis-ed-dot-${i}` });
			b.addEventListener("click", () => act.size(i));
			this.sizes.push(b);
		});

		const mosaic = group("nis-ed-mosaicopts nis-hidden");
		this.modes.set("rect", button(mosaic, ["square-dashed", "square"], t("mosaicRect"), () => act.mosaic("rect")));
		this.modes.set("brush", button(mosaic, ["brush", "paintbrush", "paintbrush-2"], t("mosaicBrush"), () => act.mosaic("brush")));

		const text = group("nis-ed-textopts nis-hidden");
		this.textBg = button(text, ["nis-text-bg"], t("textBg"), () => act.textBackground());

		// shown instead of colors and sizes while cropping
		const crop = group("nis-ed-crop-group nis-hidden");
		this.cropSize = crop.createSpan({ cls: "nis-ed-crop-size" });
		const chip = (label: string, fn: () => void, cls = "") => {
			const b = crop.createEl("button", { cls: `nis-ed-chip ${cls}`.trim() });
			b.createSpan({ text: label });
			b.addEventListener("click", fn);
			return b;
		};
		for (const [key, label] of [["free", t("cropFree")], ["original", t("cropOriginal")], ["1:1", "1:1"], ["4:3", "4:3"], ["16:9", "16:9"]]) {
			this.ratios.set(key, chip(label, () => act.ratio(key)));
		}
		crop.createDiv({ cls: "nis-ed-divider" });
		chip(t("cancel"), () => act.cancelCrop());
		const apply = chip(t("applyCrop"), () => act.applyCrop(), "nis-ed-apply mod-cta");
		const check = apply.createSpan({ cls: "nis-ed-chip-icon" });
		setFirstIcon(check, ["check"]);
		apply.prepend(check);
		this.groups = { color: colors, size: sizes, mosaic, text, crop };

		bar.createDiv({ cls: "nis-ed-spacer" });
		const transform = group("nis-ed-transform");
		button(transform, ["rotate-ccw", "undo"], t("rotateLeft"), () => act.rotate(false));
		button(transform, ["rotate-cw", "redo"], t("rotateRight"), () => act.rotate(true));
		button(transform, ["flip-horizontal-2", "flip-horizontal"], t("flip"), () => act.flip());
		const history = group("nis-ed-history");
		this.undo = button(history, ["undo-2", "undo"], t("undo"), () => act.undo());
		this.redo = button(history, ["redo-2", "redo"], t("redo"), () => act.redo());

		this.status = footer.createDiv({ cls: "nis-ed-status", attr: { role: "status" } });
		this.info = footer.createDiv({ cls: "nis-ed-info" });
		const zoom = footer.createDiv({ cls: "nis-ed-zoom" });
		button(zoom, ["zoom-out", "minus"], t("zoomOut"), () => act.zoom(1 / 1.25));
		this.zoomLabel = zoom.createEl("button", { cls: "nis-ed-zoom-label", attr: { "aria-label": t("zoomActual") } });
		this.zoomLabel.addEventListener("click", () => act.zoomActual());
		button(zoom, ["zoom-in", "plus"], t("zoomIn"), () => act.zoom(1.25));
		button(zoom, ["maximize", "expand", "scan"], t("zoomFit"), () => act.zoomFit());

		const actions = footer.createDiv({ cls: "nis-ed-actions" });
		const copy = actions.createEl("button", { cls: "nis-ed-copy", attr: { "aria-label": t("copyResultDesc") } });
		setFirstIcon(copy.createSpan({ cls: "nis-ed-chip-icon" }), ["copy"]);
		copy.createSpan({ text: t("copyResult") });
		copy.addEventListener("click", () => act.copy());
		actions.createEl("button", { text: t("cancel") }).addEventListener("click", () => act.cancel());
		this.insteadBtn = actions.createEl("button", { cls: "nis-ed-instead nis-hidden" });
		this.insteadBtn.addEventListener("click", () => this.instead?.());
		this.saveBtn = actions.createEl("button", { cls: "mod-cta", text: t("editSave"), attr: { "aria-label": `${t("editSave")} (Ctrl/Cmd+S)` } });
		this.saveBtn.addEventListener("click", () => act.save());
	}

	refresh(s: ControlState): void {
		const cropping = s.tool === "crop";
		for (const [tool, b] of this.tools) press(b, tool === s.tool);
		this.colors.forEach((b, i) => press(b, COLORS[i] === s.color));
		this.sizes.forEach((b, i) => press(b, i === s.size));
		for (const [mode, b] of this.modes) press(b, mode === s.mosaic);
		press(this.textBg, s.textBackground);
		this.groups.color.toggleClass("nis-hidden", cropping);
		this.groups.color.toggleClass("is-inactive", s.noColor);
		this.groups.size.toggleClass("nis-hidden", cropping);
		this.groups.crop.toggleClass("nis-hidden", !cropping);
		this.groups.mosaic.toggleClass("nis-hidden", s.tool !== "mosaic");
		this.groups.text.toggleClass("nis-hidden", cropping || !s.hasText);
		this.undo.toggleClass("is-disabled", !s.canUndo);
		this.redo.toggleClass("is-disabled", !s.canRedo);
	}

	showStatus(text: string, isError = false): void {
		this.status.setText(text);
		this.status.toggleClass("mod-error", isError);
	}

	showZoom(scale: number, w: number, h: number): void {
		this.zoomLabel.setText(`${Math.round(scale * 100)}%`);
		this.info.setText(`${w} × ${h} px`);
	}

	showCrop(w: number, h: number, ratio: string): void {
		this.cropSize.setText(`${Math.round(w)} × ${Math.round(h)}`);
		for (const [key, b] of this.ratios) press(b, key === ratio);
	}

	setBusy(busy: boolean): void {
		this.saveBtn.disabled = this.insteadBtn.disabled = busy;
	}

	/** Another way to save, offered after the usual one failed. */
	offer(label: string | null, run: (() => void) | null): void {
		this.instead = run;
		this.insteadBtn.setText(label ?? "");
		this.insteadBtn.toggleClass("nis-hidden", !run);
	}
}
