import { App, Modal, setIcon } from "obsidian";
import { copyCanvas, encodePicture, type EditedImage, type ExportOptions } from "./edit-image";
import { t, tf, type Key } from "./i18n";

/*
 * A small raster editor: crop, rotate, flip, and annotations (arrow, box, ellipse, pen, highlighter,
 * text, numbered steps, mosaic).
 *
 * Model: a base canvas (the picture) plus a list of annotation objects in image pixels. Annotations
 * stay editable (select, move, resize, recolor) until a crop / rotate / flip, which bakes them into a
 * new base canvas. Every change pushes an immutable state, so undo / redo moves through the history.
 *
 * View: the canvas fills the whole stage and the picture is drawn into it with a zoom factor and an
 * offset, so zooming in never creates a huge canvas.
 */

type Tool = "select" | "crop" | "arrow" | "rect" | "ellipse" | "pen" | "highlighter" | "text" | "step" | "mosaic";
const TOOLS: Tool[] = ["select", "crop", "arrow", "rect", "ellipse", "pen", "highlighter", "text", "step", "mosaic"];

type Obj =
	| { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
	| { kind: "rect"; x: number; y: number; w: number; h: number; color: string; width: number }
	| { kind: "ellipse"; x: number; y: number; w: number; h: number; color: string; width: number }
	| { kind: "pen"; pts: number[]; color: string; width: number; highlight: boolean }
	| { kind: "text"; x: number; y: number; text: string; color: string; size: number; bg: boolean }
	| { kind: "step"; x: number; y: number; n: number; color: string; size: number }
	| { kind: "mosaic"; x: number; y: number; w: number; h: number; cell: number }
	/** mosaic painted with a brush along a freehand line */
	| { kind: "mosaicPen"; pts: number[]; width: number; cell: number };

type StrokeObj = Extract<Obj, { kind: "pen" | "mosaicPen" }>;
const isStroke = (o: Obj): o is StrokeObj => o.kind === "pen" || o.kind === "mosaicPen";

interface State {
	base: HTMLCanvasElement;
	objs: Obj[];
}

interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

interface Pt {
	x: number;
	y: number;
}

/** What a crop drag changes: an edge, a corner, the whole box, or a newly drawn box. */
type CropHandle = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se" | "move" | "new";
const CROP_HANDLES: CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** A control point of the selected annotation. */
interface Handle {
	id: string;
	x: number;
	y: number;
}

const HANDLE_CURSORS: Record<string, string> = {
	nw: "nwse-resize",
	se: "nwse-resize",
	ne: "nesw-resize",
	sw: "nesw-resize",
	n: "ns-resize",
	s: "ns-resize",
	e: "ew-resize",
	w: "ew-resize",
	p1: "crosshair",
	p2: "crosshair",
};

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Saving is done by the caller (upload or write to the vault); it throws to report a failure. */
export type SaveHandler = (image: EditedImage, setStatus: (text: string) => void) => Promise<void>;

/** What the editor remembers between uses (stored in the plugin settings). */
export interface EditorPrefs {
	tool: string;
	color: string;
	size: number;
	textBg: boolean;
	/** mosaic tool: drag a rectangle, or paint with a brush */
	mosaicMode?: "rect" | "brush";
}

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

/** Set the first icon of the list that exists (icon names differ between Obsidian versions). */
function setIconSafe(el: HTMLElement, names: string[]): void {
	for (const name of names) {
		setIcon(el, name);
		if (el.querySelector("svg")) return;
	}
}

const COLORS = ["#e03131", "#f08c00", "#fab005", "#2f9e44", "#1c7ed6", "#000000", "#ffffff"];
const SIZE_LEVELS = [0.5, 1, 2];
const HISTORY_LIMIT = 40;
/** Undo steps after a crop / rotation each keep a full picture: at most this many pixels (4 bytes each) in total. */
const HISTORY_PIXELS = 80_000_000;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 8;
/** Room kept around the picture when it is fitted to the window (for the crop handles). */
const FIT_MARGIN = 24;
/** A font stack that looks good for Chinese, Japanese and Korean as well as Latin text. */
export const ANNOTATION_FONT =
	'"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", ' +
	'"Noto Sans", system-ui, -apple-system, "Segoe UI", sans-serif';
const LINE_HEIGHT = 1.25;

function normRect(r: Rect): Rect {
	return {
		x: Math.min(r.x, r.x + r.w),
		y: Math.min(r.y, r.y + r.h),
		w: Math.abs(r.w),
		h: Math.abs(r.h),
	};
}

function newCanvas(doc: Document, w: number, h: number): HTMLCanvasElement {
	const c = doc.createElement("canvas");
	c.width = Math.max(1, Math.round(w));
	c.height = Math.max(1, Math.round(h));
	return c;
}

function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
	const ctx = c.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is not available");
	return ctx;
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len2 = dx * dx + dy * dy;
	const k = len2 ? clamp(((px - x1) * dx + (py - y1) * dy) / len2, 0, 1) : 0;
	return Math.hypot(px - (x1 + k * dx), py - (y1 + k * dy));
}

function luminance(color: string): number {
	const n = parseInt(color.slice(1), 16);
	return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
}

/** Contrasting outline for text, so it stays readable on any picture. */
function outlineFor(color: string): string {
	return luminance(color) > 150 ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.9)";
}

/** Text color on a filled background of `color`. */
function inkOn(color: string): string {
	return luminance(color) > 165 ? "#1a1a1a" : "#ffffff";
}

/** Snap a direction to multiples of 15° (Shift while drawing an arrow or a straight line). */
function snapAngle(x0: number, y0: number, x: number, y: number): Pt {
	const len = Math.hypot(x - x0, y - y0);
	const step = Math.PI / 12;
	const a = Math.round(Math.atan2(y - y0, x - x0) / step) * step;
	return { x: x0 + Math.cos(a) * len, y: y0 + Math.sin(a) * len };
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
	const rr = Math.min(r, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + rr, y);
	ctx.arcTo(x + w, y, x + w, y + h, rr);
	ctx.arcTo(x + w, y + h, x, y + h, rr);
	ctx.arcTo(x, y + h, x, y, rr);
	ctx.arcTo(x, y, x + w, y, rr);
	ctx.closePath();
}

export class ImageEditorModal extends Modal {
	private history: State[] = [];
	private index = -1;
	/** The picture as it was opened; undoing back to it leaves nothing to save. */
	private original!: State;
	private tool: Tool = "arrow";
	private color = COLORS[0];
	private sizeLevel = 1;
	private textBg = false;
	private canvas!: HTMLCanvasElement;
	private stage!: HTMLDivElement;
	private statusEl!: HTMLDivElement;
	private textInput!: HTMLTextAreaElement;
	private cropBox!: HTMLDivElement;
	private cropGroup!: HTMLDivElement;
	private cropSizeEl!: HTMLSpanElement;
	private ratioBtns = new Map<string, HTMLButtonElement>();
	private colorGroup!: HTMLDivElement;
	private sizeGroup!: HTMLDivElement;
	private textGroup!: HTMLDivElement;
	private mosaicGroup!: HTMLDivElement;
	private mosaicBtns = new Map<"rect" | "brush", HTMLButtonElement>();
	private mosaicMode: "rect" | "brush" = "rect";
	/** pointer position over the picture, for the brush-size preview */
	private hoverPt: Pt | null = null;
	private pixelCache = new WeakMap<HTMLCanvasElement, Map<number, HTMLCanvasElement>>();
	private textBgBtn!: HTMLButtonElement;
	private infoEl!: HTMLDivElement;
	private zoomLabel!: HTMLButtonElement;
	private toolBtns = new Map<Tool, HTMLButtonElement>();
	private colorBtns: HTMLButtonElement[] = [];
	private sizeBtns: HTMLButtonElement[] = [];
	private undoBtn!: HTMLButtonElement;
	private redoBtn!: HTMLButtonElement;
	private saveBtn!: HTMLButtonElement;
	/** Zoom factor and position of the picture's top-left corner in the stage (CSS pixels). */
	private view = { scale: 1, x: 0, y: 0 };
	/** Follow the window size until the user zooms or pans. */
	private fitted = true;
	private dpr = 1;
	private checker: CanvasPattern | null = null;
	private draft: Obj | null = null;
	/** An annotation being moved or resized: shown in place of the stored one until released. */
	private live: { index: number; obj: Obj } | null = null;
	private cropRect: Rect | null = null;
	private cropRatio: number | null = null;
	private cropRatioKey = "free";
	private cropDrag: { handle: CropHandle; start: Pt; orig: Rect; moved: boolean } | null = null;
	private prevTool: Tool = "arrow";
	private accent = "#7c5cff";
	private selected = -1;
	private drag:
		| { mode: "draw"; x: number; y: number }
		| { mode: "move"; x: number; y: number; orig: Obj }
		| { mode: "handle"; x: number; y: number; orig: Obj; handle: string }
		| { mode: "pan"; sx: number; sy: number; vx: number; vy: number }
		| null = null;
	private textAt: { x: number; y: number; editIndex: number } | null = null;
	private spaceDown = false;
	private busy = false;
	private escArmed = false;
	private resizeObs: ResizeObserver | null = null;
	private mosaicCache = new WeakMap<Obj, { base: HTMLCanvasElement; small: HTMLCanvasElement }>();
	private cleanup: Array<() => void> = [];

	constructor(
		app: App,
		private source: HTMLCanvasElement,
		private exportOptions: ExportOptions,
		private prefs: EditorPrefs | null,
		private onPrefs: (prefs: EditorPrefs) => void,
		private onSave: SaveHandler,
	) {
		super(app);
	}

	// ── state ──────────────────────────────────────────────────────────

	private get state(): State {
		return this.history[this.index];
	}

	private push(state: State): void {
		this.history = this.history.slice(0, this.index + 1);
		this.history.push(state);
		this.trimHistory();
		this.index = this.history.length - 1;
		this.escArmed = false;
		this.refreshButtons();
		this.render();
	}

	/** Forget the oldest steps when there are too many, or when their pictures take too much memory. */
	private trimHistory(): void {
		const pixels = () => Array.from(new Set(this.history.map((h) => h.base))).reduce((sum, c) => sum + c.width * c.height, 0);
		while (this.history.length > HISTORY_LIMIT || (this.history.length > 2 && pixels() > HISTORY_PIXELS)) this.history.shift();
	}

	private undo(): void {
		if (this.index <= 0) return;
		this.goTo(this.index - 1);
	}

	private redo(): void {
		if (this.index >= this.history.length - 1) return;
		this.goTo(this.index + 1);
	}

	private goTo(index: number): void {
		const before = this.state.base;
		this.index = index;
		this.selected = -1;
		this.escArmed = false;
		this.resetCropBox();
		this.refreshButtons();
		if (before.width !== this.state.base.width || before.height !== this.state.base.height) this.fitView();
		this.render();
		this.updateOverlays();
	}

	get dirty(): boolean {
		return this.state !== this.original;
	}

	/** Stroke width / text size / mosaic cell, relative to the picture so they look the same on any size. */
	private unit(level = this.sizeLevel): number {
		const b = this.state.base;
		return Math.max(1, Math.max(b.width, b.height) / 400) * SIZE_LEVELS[level];
	}

	private strokeWidth(): number {
		return Math.max(1, Math.round(3 * this.unit()));
	}

	private highlightWidth(): number {
		return Math.max(4, Math.round(12 * this.unit()));
	}

	private textSize(): number {
		return Math.max(8, Math.round(16 * this.unit()));
	}

	private stepSize(): number {
		return Math.max(6, Math.round(11 * this.unit()));
	}

	private mosaicCell(): number {
		return Math.max(4, Math.round(6 * this.unit()));
	}

	/** Width of the mosaic brush (thin / medium / thick). */
	private mosaicBrushWidth(): number {
		return Math.max(8, Math.round(16 * this.unit()));
	}

	private setMosaicMode(mode: "rect" | "brush"): void {
		this.mosaicMode = mode;
		if (this.tool !== "mosaic") this.setTool("mosaic");
		this.setStatus(this.toolHint());
		this.refreshButtons();
		this.render();
	}

	private nextStep(): number {
		let n = 0;
		for (const o of this.state.objs) if (o.kind === "step") n = Math.max(n, o.n);
		return n + 1;
	}

	// ── UI ─────────────────────────────────────────────────────────────

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass("nis-editor-modal");
		this.titleEl.setText(t("editorTitle"));
		const doc = contentEl.ownerDocument;

		const base = newCanvas(doc, this.source.width, this.source.height);
		ctx2d(base).drawImage(this.source, 0, 0);
		this.original = { base, objs: [] };
		this.history = [this.original];
		this.index = 0;

		this.accent = getComputedStyle(modalEl).getPropertyValue("--interactive-accent").trim() || this.accent;
		if (this.prefs) {
			if (COLORS.includes(this.prefs.color)) this.color = this.prefs.color;
			if (this.prefs.size >= 0 && this.prefs.size < SIZE_LEVELS.length) this.sizeLevel = this.prefs.size;
			this.textBg = !!this.prefs.textBg;
			if (this.prefs.mosaicMode === "brush") this.mosaicMode = "brush";
		}

		const bar = contentEl.createDiv({ cls: "nis-ed-toolbar" });
		// clicking the toolbar must not take the focus out of the text being typed
		bar.addEventListener("mousedown", (e) => {
			if (this.textAt && (e.target as HTMLElement).closest("button")) e.preventDefault();
		});
		const group = (cls: string) => bar.createDiv({ cls: `nis-ed-group ${cls}` });
		const button = (parent: HTMLElement, icon: string | string[], label: string, fn: () => void) => {
			const b = parent.createEl("button", { cls: "nis-ed-btn clickable-icon", attr: { "aria-label": label } });
			setIconSafe(b, Array.isArray(icon) ? icon : [icon]);
			b.addEventListener("click", (e) => {
				e.preventDefault();
				fn();
			});
			return b;
		};

		const tools = group("nis-ed-tools");
		const toolDefs: Array<[Tool, string[], Key]> = [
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
		for (const [tool, icon, label] of toolDefs) {
			this.toolBtns.set(tool, button(tools, icon, t(label), () => this.setTool(tool)));
		}

		this.colorGroup = group("nis-ed-colors");
		for (const c of COLORS) {
			const b = this.colorGroup.createEl("button", { cls: "nis-ed-swatch", attr: { "aria-label": `${t("color")} ${c}` } });
			// the color sits on an inner element: themes style <button> backgrounds with high specificity
			b.createSpan({ cls: "nis-ed-swatch-color" }).setCssProps({ "--nis-swatch": c });
			b.addEventListener("click", () => {
				this.color = c;
				this.applyToSelection({ color: c });
				this.restyleTextInput();
				this.refreshButtons();
			});
			this.colorBtns.push(b);
		}

		this.sizeGroup = group("nis-ed-sizes");
		const sizeLabels = [t("sizeThin"), t("sizeMedium"), t("sizeThick")];
		SIZE_LEVELS.forEach((_, i) => {
			const b = this.sizeGroup.createEl("button", { cls: "nis-ed-size", attr: { "aria-label": sizeLabels[i] } });
			b.createSpan({ cls: `nis-ed-dot nis-ed-dot-${i}` });
			b.addEventListener("click", () => {
				this.sizeLevel = i;
				this.applyToSelection({ size: true });
				this.restyleTextInput();
				this.refreshButtons();
			});
			this.sizeBtns.push(b);
		});

		// text options: shown for the text tool or a selected text
		// mosaic options: rectangle or brush
		this.mosaicGroup = group("nis-ed-mosaicopts nis-hidden");
		this.mosaicBtns.set("rect", button(this.mosaicGroup, ["square-dashed", "square"], t("mosaicRect"), () => this.setMosaicMode("rect")));
		this.mosaicBtns.set("brush", button(this.mosaicGroup, ["brush", "paintbrush", "paintbrush-2"], t("mosaicBrush"), () => this.setMosaicMode("brush")));

		this.textGroup = group("nis-ed-textopts nis-hidden");
		this.textBgBtn = button(this.textGroup, ["nis-text-bg"], t("textBg"), () => {
			this.textBg = !this.textBg;
			this.applyToSelection({ bg: this.textBg });
			this.restyleTextInput();
			this.refreshButtons();
		});

		// shown instead of colors and sizes while cropping
		this.cropGroup = group("nis-ed-crop-group nis-hidden");
		this.cropSizeEl = this.cropGroup.createSpan({ cls: "nis-ed-crop-size" });
		const ratios: Array<[string, string]> = [
			["free", t("cropFree")],
			["original", t("cropOriginal")],
			["1:1", "1:1"],
			["4:3", "4:3"],
			["16:9", "16:9"],
		];
		for (const [key, label] of ratios) {
			const b = this.cropGroup.createEl("button", { cls: "nis-ed-chip", text: label });
			b.addEventListener("click", () => this.setCropRatio(key));
			this.ratioBtns.set(key, b);
		}
		this.cropGroup.createDiv({ cls: "nis-ed-divider" });
		const cancelCrop = this.cropGroup.createEl("button", { cls: "nis-ed-chip", text: t("cancel") });
		cancelCrop.addEventListener("click", () => this.cancelCrop());
		const applyCrop = this.cropGroup.createEl("button", { cls: "nis-ed-chip nis-ed-apply mod-cta" });
		setIconSafe(applyCrop.createSpan({ cls: "nis-ed-chip-icon" }), ["check"]);
		applyCrop.createSpan({ text: t("applyCrop") });
		applyCrop.addEventListener("click", () => this.applyCrop());

		bar.createDiv({ cls: "nis-ed-spacer" });
		const transform = group("nis-ed-transform");
		button(transform, ["rotate-ccw", "undo"], t("rotateLeft"), () => this.rotate(-1));
		button(transform, ["rotate-cw", "redo"], t("rotateRight"), () => this.rotate(1));
		button(transform, ["flip-horizontal-2", "flip-horizontal"], t("flip"), () => this.flip());

		const hist = group("nis-ed-history");
		this.undoBtn = button(hist, ["undo-2", "undo"], t("undo"), () => this.undo());
		this.redoBtn = button(hist, ["redo-2", "redo"], t("redo"), () => this.redo());

		this.stage = contentEl.createDiv({ cls: "nis-ed-stage" });
		this.canvas = this.stage.createEl("canvas", { cls: "nis-ed-canvas" });
		this.textInput = this.stage.createEl("textarea", {
			cls: "nis-ed-text nis-hidden",
			attr: { rows: "1", placeholder: t("textPlaceholder"), spellcheck: "false" },
		});
		this.cropBox = this.stage.createDiv({ cls: "nis-ed-crop nis-hidden" });
		const grid = this.cropBox.createDiv({ cls: "nis-ed-crop-grid" });
		for (const line of ["v1", "v2", "h1", "h2"]) grid.createDiv({ cls: `nis-ed-crop-line nis-ed-crop-${line}` });
		for (const h of CROP_HANDLES) this.cropBox.createDiv({ cls: "nis-ed-crop-h", attr: { "data-handle": h } });

		const footer = contentEl.createDiv({ cls: "nis-ed-footer" });
		this.statusEl = footer.createDiv({ cls: "nis-ed-status" });
		this.infoEl = footer.createDiv({ cls: "nis-ed-info" });
		const zoom = footer.createDiv({ cls: "nis-ed-zoom" });
		button(zoom, ["zoom-out", "minus"], t("zoomOut"), () => this.zoomBy(1 / 1.25));
		this.zoomLabel = zoom.createEl("button", { cls: "nis-ed-zoom-label", attr: { "aria-label": t("zoomActual") } });
		this.zoomLabel.addEventListener("click", () => this.zoomTo(1));
		button(zoom, ["zoom-in", "plus"], t("zoomIn"), () => this.zoomBy(1.25));
		button(zoom, ["maximize", "expand", "scan"], t("zoomFit"), () => {
			this.fitView();
			this.render();
			this.updateOverlays();
		});
		const actions = footer.createDiv({ cls: "nis-ed-actions" });
		const copy = actions.createEl("button", { cls: "nis-ed-copy", attr: { "aria-label": t("copyResultDesc") } });
		setIconSafe(copy.createSpan({ cls: "nis-ed-chip-icon" }), ["copy"]);
		copy.createSpan({ text: t("copyResult") });
		copy.addEventListener("click", () => void this.copyResult());
		const cancel = actions.createEl("button", { text: t("cancel") });
		cancel.addEventListener("click", () => this.requestClose());
		this.saveBtn = actions.createEl("button", { cls: "mod-cta", text: t("editSave"), attr: { "aria-label": `${t("editSave")} (Ctrl/Cmd+S)` } });
		this.saveBtn.addEventListener("click", () => void this.save());

		this.stage.addEventListener("pointerdown", (e) => this.onDown(e));
		this.stage.addEventListener("pointermove", (e) => this.onMove(e));
		this.stage.addEventListener("pointerup", (e) => this.onUp(e));
		this.stage.addEventListener("pointercancel", (e) => this.onUp(e));
		this.stage.addEventListener("pointerleave", () => {
			if (!this.hoverPt) return;
			this.hoverPt = null;
			this.render();
		});
		this.stage.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
		// middle button: pan (and no auto-scroll)
		this.stage.addEventListener("auxclick", (e) => e.preventDefault());
		// with the pointer captured by the stage, clicks are reported on the stage
		this.stage.addEventListener("dblclick", (e) => this.onDoubleClick(e));
		this.textInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				this.commitText();
			} else if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				this.cancelText();
			}
		});
		this.textInput.addEventListener("input", () => this.restyleTextInput());
		this.textInput.addEventListener("blur", () => this.commitText());

		// hold Space to pan
		const win = doc.defaultView ?? window;
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.code !== "Space" || this.textAt || e.repeat) return;
			const tag = (e.target as HTMLElement)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA") return;
			e.preventDefault();
			this.spaceDown = true;
			this.updateCursor();
		};
		const onKeyUp = (e: KeyboardEvent) => {
			if (e.code !== "Space") return;
			this.spaceDown = false;
			this.updateCursor();
		};
		const onBlur = () => {
			this.spaceDown = false;
		};
		doc.addEventListener("keydown", onKeyDown, true);
		doc.addEventListener("keyup", onKeyUp, true);
		win.addEventListener("blur", onBlur);
		this.cleanup.push(() => {
			doc.removeEventListener("keydown", onKeyDown, true);
			doc.removeEventListener("keyup", onKeyUp, true);
			win.removeEventListener("blur", onBlur);
		});

		this.registerKeys();
		this.guardClose();
		this.resizeObs = new ResizeObserver(() => this.layout());
		this.resizeObs.observe(this.stage);
		const start = this.prefs && (TOOLS as string[]).includes(this.prefs.tool) && this.prefs.tool !== "crop" ? (this.prefs.tool as Tool) : "arrow";
		this.setTool(start);
		this.refreshButtons();
		this.layout();
	}

	onClose(): void {
		this.onPrefs({
			tool: this.tool === "crop" ? this.prevTool : this.tool,
			color: this.color,
			size: this.sizeLevel,
			textBg: this.textBg,
			mosaicMode: this.mosaicMode,
		});
		this.cleanup.forEach((f) => f());
		this.cleanup = [];
		this.resizeObs?.disconnect();
		if (this.frame) (this.canvas.ownerDocument.defaultView ?? window).cancelAnimationFrame(this.frame);
		this.contentEl.empty();
	}

	private registerKeys(): void {
		const key = (mods: Array<"Mod" | "Shift">, k: string, fn: () => void) =>
			this.scope.register(mods, k, (e) => {
				if (this.textAt) return true; // typing in the text box
				e.preventDefault();
				fn();
				return false;
			});
		key(["Mod"], "z", () => this.undo());
		key(["Mod", "Shift"], "z", () => this.redo());
		key(["Mod"], "y", () => this.redo());
		key(["Mod"], "c", () => void this.copyResult());
		// also while typing a text: save() finishes it first
		this.scope.register(["Mod"], "s", (e) => {
			e.preventDefault();
			void this.save();
			return false;
		});
		const arrows: Array<[string, number, number]> = [
			["ArrowLeft", -1, 0],
			["ArrowRight", 1, 0],
			["ArrowUp", 0, -1],
			["ArrowDown", 0, 1],
		];
		for (const [k, dx, dy] of arrows) {
			key([], k, () => this.nudge(dx, dy));
			key(["Shift"], k, () => this.nudge(10 * dx, 10 * dy));
		}
		key([], "Delete", () => this.deleteSelected());
		key([], "Backspace", () => this.deleteSelected());
		key([], "Enter", () => {
			if (this.tool === "crop") this.applyCrop();
		});
		const toolKeys: Record<string, Tool> = {
			v: "select",
			c: "crop",
			a: "arrow",
			r: "rect",
			o: "ellipse",
			p: "pen",
			h: "highlighter",
			t: "text",
			n: "step",
		};
		for (const [k, tool] of Object.entries(toolKeys)) key([], k, () => this.setTool(tool));
		// M: mosaic tool; pressed again, switch between rectangle and brush
		key([], "m", () => {
			if (this.tool === "mosaic") this.setMosaicMode(this.mosaicMode === "rect" ? "brush" : "rect");
			else this.setTool("mosaic");
		});
		key([], "=", () => this.zoomBy(1.25));
		key(["Shift"], "=", () => this.zoomBy(1.25));
		key([], "+", () => this.zoomBy(1.25));
		key([], "-", () => this.zoomBy(1 / 1.25));
		key([], "0", () => {
			this.fitView();
			this.render();
			this.updateOverlays();
		});
		key([], "1", () => this.zoomTo(1));
	}

	/**
	 * Obsidian calls this when Escape is pressed (its default closes the modal).
	 * Cancel the current step first, and never drop unsaved edits with a single key press.
	 */
	onEscapeKey(): void {
		if (this.textAt) return this.cancelText();
		if (this.tool === "crop") return this.cancelCrop();
		if (this.selected >= 0) {
			this.selected = -1;
			this.refreshButtons();
			this.render();
			return;
		}
		this.requestClose();
	}

	private requestClose(): void {
		if (this.dirty && !this.escArmed) {
			this.setStatus(t("discardHint"));
			this.escArmed = true;
			return;
		}
		this.close();
	}

	/** A click on the backdrop or the × button must not silently throw away the edits either. */
	private guardClose(): void {
		this.containerEl.addEventListener(
			"click",
			(e) => {
				const el = e.target as HTMLElement;
				const isBg = el.classList?.contains("modal-bg");
				const isX = !!el.closest?.(".modal-close-button");
				if (!(isBg || isX) || !this.dirty || this.escArmed) return;
				e.stopPropagation();
				e.preventDefault();
				this.requestClose();
			},
			true,
		);
	}

	private setStatus(text: string, isError = false): void {
		this.escArmed = false; // the "press Esc again" hint is no longer shown
		this.statusEl.setText(text);
		this.statusEl.toggleClass("mod-error", isError);
	}

	/** A short tip for the current tool. */
	private toolHint(): string {
		switch (this.tool) {
			case "crop":
				return t("cropHint");
			case "select":
				return t("hintSelect");
			case "arrow":
				return t("hintArrow");
			case "rect":
			case "ellipse":
				return t("hintShape");
			case "pen":
			case "highlighter":
				return t("hintPen");
			case "text":
				return t("hintText");
			case "step":
				return tf("hintStep", { n: this.nextStep() });
			case "mosaic":
				return t(this.mosaicMode === "brush" ? "hintMosaicBrush" : "hintMosaicRect");
			default:
				return "";
		}
	}

	private setTool(tool: Tool): void {
		if (this.textAt) this.commitText();
		if (tool === "crop" && this.tool === "crop") return;
		if (tool === "crop") this.prevTool = this.tool;
		this.tool = tool;
		if (tool === "crop") this.enterCrop();
		else this.exitCrop();
		if (tool !== "select") this.selected = -1;
		this.setStatus(this.toolHint());
		this.refreshButtons();
		this.updateCursor();
		this.render();
	}

	private selectedObj(): Obj | undefined {
		return this.selected >= 0 ? this.state.objs[this.selected] : undefined;
	}

	private refreshButtons(): void {
		for (const [tool, b] of this.toolBtns) b.toggleClass("is-active", tool === this.tool);
		this.colorBtns.forEach((b, i) => b.toggleClass("is-active", COLORS[i] === this.color));
		this.sizeBtns.forEach((b, i) => b.toggleClass("is-active", i === this.sizeLevel));
		const cropping = this.tool === "crop";
		this.colorGroup?.toggleClass("nis-hidden", cropping);
		this.sizeGroup?.toggleClass("nis-hidden", cropping);
		this.cropGroup?.toggleClass("nis-hidden", !cropping);
		const sel = this.selectedObj();
		// mosaic has no color
		this.colorGroup?.toggleClass("is-inactive", this.tool === "mosaic" || sel?.kind === "mosaic" || sel?.kind === "mosaicPen");
		this.mosaicGroup?.toggleClass("nis-hidden", this.tool !== "mosaic");
		for (const [mode, b] of this.mosaicBtns) b.toggleClass("is-active", mode === this.mosaicMode);
		const textish = this.tool === "text" || sel?.kind === "text";
		this.textGroup?.toggleClass("nis-hidden", cropping || !textish);
		this.textBgBtn?.toggleClass("is-active", sel?.kind === "text" ? sel.bg : this.textBg);
		this.undoBtn?.toggleClass("is-disabled", this.index <= 0);
		this.redoBtn?.toggleClass("is-disabled", this.index >= this.history.length - 1);
	}

	// ── view: zoom & pan ───────────────────────────────────────────────

	/** Size the canvas to the stage, then keep the picture fitted (or in place). */
	private layout(): void {
		if (!this.stage) return;
		const win = this.canvas.ownerDocument.defaultView ?? window;
		this.dpr = win.devicePixelRatio || 1;
		const w = this.stage.clientWidth;
		const h = this.stage.clientHeight;
		this.canvas.width = Math.max(1, Math.round(w * this.dpr));
		this.canvas.height = Math.max(1, Math.round(h * this.dpr));
		this.canvas.setCssStyles({ width: `${w}px`, height: `${h}px` });
		if (this.fitted) this.fitView();
		else this.clampView();
		this.draw(); // now: resizing has just cleared the canvas
		this.updateOverlays();
	}

	/** The whole picture in view, at most at 100 %. */
	private fitView(): void {
		const b = this.state.base;
		const sw = this.stage.clientWidth;
		const sh = this.stage.clientHeight;
		const s = clamp(Math.min(1, (sw - 2 * FIT_MARGIN) / b.width, (sh - 2 * FIT_MARGIN) / b.height), MIN_ZOOM, 1);
		this.view = { scale: s, x: (sw - b.width * s) / 2, y: (sh - b.height * s) / 2 };
		this.fitted = true;
		this.updateZoomLabel();
	}

	/** Keep at least a strip of the picture on screen. */
	private clampView(): void {
		const b = this.state.base;
		const sw = this.stage.clientWidth;
		const sh = this.stage.clientHeight;
		const w = b.width * this.view.scale;
		const h = b.height * this.view.scale;
		const keep = 48;
		this.view.x = clamp(this.view.x, Math.min(keep - w, (sw - w) / 2), Math.max(sw - keep, (sw - w) / 2));
		this.view.y = clamp(this.view.y, Math.min(keep - h, (sh - h) / 2), Math.max(sh - keep, (sh - h) / 2));
		this.updateZoomLabel();
	}

	/** Zoom to `scale`, keeping the point (cx, cy) of the stage still (default: its centre). */
	private zoomTo(scale: number, cx?: number, cy?: number): void {
		const s = clamp(scale, MIN_ZOOM, MAX_ZOOM);
		const px = cx ?? this.stage.clientWidth / 2;
		const py = cy ?? this.stage.clientHeight / 2;
		const ix = (px - this.view.x) / this.view.scale;
		const iy = (py - this.view.y) / this.view.scale;
		this.view = { scale: s, x: px - ix * s, y: py - iy * s };
		this.fitted = false;
		this.clampView();
		this.render();
		this.updateOverlays();
	}

	private zoomBy(factor: number, cx?: number, cy?: number): void {
		this.zoomTo(this.view.scale * factor, cx, cy);
	}

	private updateZoomLabel(): void {
		this.zoomLabel?.setText(`${Math.round(this.view.scale * 100)}%`);
		const b = this.state.base;
		this.infoEl?.setText(`${b.width} × ${b.height} px`);
	}

	private onWheel(e: WheelEvent): void {
		e.preventDefault();
		const r = this.stage.getBoundingClientRect();
		if (e.ctrlKey || e.metaKey) {
			// mouse wheel with Ctrl/⌘, or a trackpad pinch
			const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
			this.zoomBy(factor, e.clientX - r.left, e.clientY - r.top);
			return;
		}
		const k = e.deltaMode === 1 ? 16 : 1;
		let dx = e.deltaX * k;
		let dy = e.deltaY * k;
		if (e.shiftKey && !dx) {
			dx = dy;
			dy = 0;
		}
		this.view.x -= dx;
		this.view.y -= dy;
		this.fitted = false;
		this.clampView();
		this.render();
		this.updateOverlays();
	}

	/** Keep the HTML parts over the canvas (crop box, text box) in place after a zoom or pan. */
	private updateOverlays(): void {
		this.updateCrop();
		if (this.textAt) this.restyleTextInput();
	}

	// ── drawing ────────────────────────────────────────────────────────

	private checkerPattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
		if (this.checker) return this.checker;
		const c = newCanvas(this.canvas.ownerDocument, 16, 16);
		const cctx = ctx2d(c);
		cctx.fillStyle = "#ffffff";
		cctx.fillRect(0, 0, 16, 16);
		cctx.fillStyle = "#e3e3e3";
		cctx.fillRect(0, 0, 8, 8);
		cctx.fillRect(8, 8, 8, 8);
		this.checker = ctx.createPattern(c, "repeat");
		return this.checker;
	}

	/** The annotations as shown now: with a move / resize in progress and without the text being typed. */
	private shownObjs(): Obj[] {
		const editing = this.textAt?.editIndex ?? -1;
		const objs: Obj[] = [];
		this.state.objs.forEach((o, i) => {
			if (i === editing) return;
			objs.push(this.live && this.live.index === i ? this.live.obj : o);
		});
		if (this.draft) objs.push(this.draft);
		return objs;
	}

	private frame = 0;

	/** Draw at the next frame. Several changes before that (fast pointer moves) are drawn once. */
	private render(): void {
		if (this.frame || !this.canvas) return;
		const win = this.canvas.ownerDocument.defaultView ?? window;
		this.frame = win.requestAnimationFrame(() => {
			this.frame = 0;
			this.draw();
		});
	}

	private draw(): void {
		if (!this.canvas) return;
		const ctx = ctx2d(this.canvas);
		const { scale: s, x, y } = this.view;
		const d = this.dpr;
		const b = this.state.base;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

		// the picture's shadow and a checkerboard behind transparent pixels
		ctx.setTransform(d, 0, 0, d, 0, 0);
		ctx.save();
		ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
		ctx.shadowBlur = 24;
		ctx.shadowOffsetY = 6;
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(x, y, b.width * s, b.height * s);
		ctx.restore();
		const pattern = this.checkerPattern(ctx);
		if (pattern) {
			ctx.fillStyle = pattern;
			ctx.fillRect(x, y, b.width * s, b.height * s);
		}

		ctx.setTransform(d * s, 0, 0, d * s, d * x, d * y);
		// individual pixels only when zoomed in far (precise work); smooth otherwise
		ctx.imageSmoothingEnabled = s < 4;
		ctx.imageSmoothingQuality = "high";
		this.paint(ctx, b, this.shownObjs());
		ctx.imageSmoothingEnabled = true;

		const sel = this.selected >= 0 ? (this.live?.index === this.selected ? this.live.obj : this.state.objs[this.selected]) : null;
		if (sel && this.textAt?.editIndex !== this.selected) this.paintSelection(ctx, sel);
		if (this.hoverPt && this.tool === "mosaic" && this.mosaicMode === "brush" && !this.spaceDown) {
			// brush size preview
			const r = (this.draft?.kind === "mosaicPen" ? this.draft.width : this.mosaicBrushWidth()) / 2;
			ctx.save();
			ctx.beginPath();
			ctx.arc(this.hoverPt.x, this.hoverPt.y, r, 0, Math.PI * 2);
			ctx.lineWidth = 3 / s;
			ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
			ctx.stroke();
			ctx.lineWidth = 1.5 / s;
			ctx.strokeStyle = "#ffffff";
			ctx.stroke();
			ctx.restore();
		}
	}

	/** Dashed outline and control points of the selected annotation (sizes in screen pixels). */
	private paintSelection(ctx: CanvasRenderingContext2D, o: Obj): void {
		const s = this.view.scale;
		ctx.save();
		ctx.lineWidth = 1.5 / s;
		ctx.strokeStyle = this.accent;
		if (o.kind !== "arrow") {
			const r = this.bounds(ctx, o);
			const pad = 4 / s;
			ctx.setLineDash([5 / s, 3 / s]);
			ctx.strokeRect(r.x - pad, r.y - pad, r.w + 2 * pad, r.h + 2 * pad);
			ctx.setLineDash([]);
		}
		const k = 8 / s;
		for (const h of this.handlesOf(ctx, o)) {
			ctx.fillStyle = "#ffffff";
			ctx.beginPath();
			if (o.kind === "arrow") ctx.arc(h.x, h.y, k * 0.6, 0, Math.PI * 2);
			else ctx.rect(h.x - k / 2, h.y - k / 2, k, k);
			ctx.fill();
			ctx.stroke();
		}
		ctx.restore();
	}

	/** Draw the picture with its annotations (also used for export at full size). */
	private paint(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, objs: Obj[]): void {
		ctx.drawImage(base, 0, 0);
		for (const o of objs) {
			if (o.kind === "mosaic") this.paintMosaic(ctx, base, o);
			else if (o.kind === "mosaicPen") this.paintMosaicPen(ctx, base, o);
		}
		for (const o of objs) {
			switch (o.kind) {
				case "arrow":
					this.paintArrow(ctx, o);
					break;
				case "rect": {
					const r = normRect(o);
					ctx.save();
					ctx.strokeStyle = o.color;
					ctx.lineWidth = o.width;
					ctx.lineJoin = "round";
					ctx.strokeRect(r.x, r.y, r.w, r.h);
					ctx.restore();
					break;
				}
				case "ellipse": {
					const r = normRect(o);
					ctx.save();
					ctx.strokeStyle = o.color;
					ctx.lineWidth = o.width;
					ctx.beginPath();
					ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(0.5, r.w / 2), Math.max(0.5, r.h / 2), 0, 0, Math.PI * 2);
					ctx.stroke();
					ctx.restore();
					break;
				}
				case "pen":
					this.paintPen(ctx, o);
					break;
				case "text":
					this.paintText(ctx, o);
					break;
				case "step":
					this.paintStep(ctx, o);
					break;
			}
		}
	}

	private paintArrow(ctx: CanvasRenderingContext2D, o: Extract<Obj, { kind: "arrow" }>): void {
		const ang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
		const len = Math.hypot(o.x2 - o.x1, o.y2 - o.y1);
		const head = Math.min(len * 0.6, Math.max(10, o.width * 4.5));
		const bx = o.x2 - Math.cos(ang) * head * 0.8;
		const by = o.y2 - Math.sin(ang) * head * 0.8;
		ctx.save();
		ctx.strokeStyle = ctx.fillStyle = o.color;
		ctx.lineWidth = o.width;
		ctx.lineCap = "round";
		ctx.beginPath();
		ctx.moveTo(o.x1, o.y1);
		ctx.lineTo(bx, by);
		ctx.stroke();
		ctx.beginPath();
		ctx.moveTo(o.x2, o.y2);
		ctx.lineTo(o.x2 - Math.cos(ang - 0.45) * head, o.y2 - Math.sin(ang - 0.45) * head);
		ctx.lineTo(o.x2 - Math.cos(ang + 0.45) * head, o.y2 - Math.sin(ang + 0.45) * head);
		ctx.closePath();
		ctx.fill();
		ctx.restore();
	}

	/** A smooth path through freehand points. */
	private tracePath(ctx: CanvasRenderingContext2D, p: number[]): void {
		ctx.beginPath();
		ctx.moveTo(p[0], p[1]);
		if (p.length === 2) ctx.lineTo(p[0] + 0.01, p[1]);
		else if (p.length === 4) ctx.lineTo(p[2], p[3]);
		else {
			for (let i = 2; i < p.length - 2; i += 2) {
				const mx = (p[i] + p[i + 2]) / 2;
				const my = (p[i + 1] + p[i + 3]) / 2;
				ctx.quadraticCurveTo(p[i], p[i + 1], mx, my);
			}
			ctx.lineTo(p[p.length - 2], p[p.length - 1]);
		}
	}

	/** A smooth freehand line through the points (a highlighter is wide and see-through). */
	private paintPen(ctx: CanvasRenderingContext2D, o: Extract<Obj, { kind: "pen" }>): void {
		if (o.pts.length < 2) return;
		ctx.save();
		ctx.strokeStyle = o.color;
		ctx.lineWidth = o.width;
		ctx.lineCap = "round";
		ctx.lineJoin = "round";
		if (o.highlight) ctx.globalAlpha = 0.4;
		this.tracePath(ctx, o.pts);
		ctx.stroke();
		ctx.restore();
	}

	/** The whole picture shrunk to one pixel per mosaic cell (kept for each picture and cell size). */
	private pixelated(base: HTMLCanvasElement, cell: number): HTMLCanvasElement {
		let byCell = this.pixelCache.get(base);
		if (!byCell) {
			byCell = new Map();
			this.pixelCache.set(base, byCell);
		}
		let small = byCell.get(cell);
		if (!small) {
			small = newCanvas(base.ownerDocument, Math.ceil(base.width / cell), Math.ceil(base.height / cell));
			const sctx = ctx2d(small);
			sctx.imageSmoothingEnabled = true;
			sctx.imageSmoothingQuality = "high";
			sctx.drawImage(base, 0, 0, small.width * cell, small.height * cell, 0, 0, small.width, small.height);
			byCell.set(cell, small);
		}
		return small;
	}

	/** Mosaic painted with a brush: the pixelated picture, shown only where the brush went. */
	private paintMosaicPen(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, o: Extract<Obj, { kind: "mosaicPen" }>): void {
		if (o.pts.length < 2) return;
		if (o === this.draft) {
			// while painting: stroke with the pixelated picture itself, no mask to rebuild for every move
			const pattern = ctx.createPattern(this.pixelated(base, o.cell), "no-repeat");
			if (!pattern) return;
			pattern.setTransform(new DOMMatrix([o.cell, 0, 0, o.cell, 0, 0]));
			ctx.save();
			ctx.beginPath();
			ctx.rect(0, 0, base.width, base.height);
			ctx.clip();
			ctx.imageSmoothingEnabled = false;
			ctx.strokeStyle = pattern;
			ctx.lineWidth = o.width;
			ctx.lineCap = "round";
			ctx.lineJoin = "round";
			this.tracePath(ctx, o.pts);
			ctx.stroke();
			ctx.restore();
			return;
		}
		const b = this.bounds(ctx, o);
		const x = Math.max(0, Math.floor(b.x));
		const y = Math.max(0, Math.floor(b.y));
		const w = Math.min(base.width, Math.ceil(b.x + b.w)) - x;
		const h = Math.min(base.height, Math.ceil(b.y + b.h)) - y;
		if (w < 1 || h < 1) return;
		const cached = this.mosaicCache.get(o);
		let patch = cached?.base === base ? cached.small : null;
		if (!patch) {
			patch = newCanvas(base.ownerDocument, w, h);
			const pctx = ctx2d(patch);
			// the brush stroke is the mask…
			pctx.translate(-x, -y);
			pctx.strokeStyle = "#000";
			pctx.lineWidth = o.width;
			pctx.lineCap = "round";
			pctx.lineJoin = "round";
			this.tracePath(pctx, o.pts);
			pctx.stroke();
			// …filled with the pixelated picture (cells line up across strokes)
			pctx.setTransform(1, 0, 0, 1, 0, 0);
			pctx.globalCompositeOperation = "source-in";
			pctx.imageSmoothingEnabled = false;
			const small = this.pixelated(base, o.cell);
			pctx.drawImage(small, 0, 0, small.width, small.height, -x, -y, small.width * o.cell, small.height * o.cell);
			this.mosaicCache.set(o, { base, small: patch });
		}
		ctx.drawImage(patch, x, y);
	}

	private textFont(size: number): string {
		return `600 ${size}px ${ANNOTATION_FONT}`;
	}

	/** Size of a (multi-line) text and, with a background, the padding around it. */
	private textBox(ctx: CanvasRenderingContext2D, o: Extract<Obj, { kind: "text" }>): Rect & { pad: number } {
		ctx.save();
		ctx.font = this.textFont(o.size);
		const lines = o.text.split("\n");
		const w = Math.max(...lines.map((l) => ctx.measureText(l).width), o.size * 0.5);
		ctx.restore();
		const h = lines.length * o.size * LINE_HEIGHT;
		const pad = o.bg ? o.size * 0.35 : 0;
		return { x: o.x - pad, y: o.y - pad, w: w + 2 * pad, h: h + 2 * pad, pad };
	}

	private paintText(ctx: CanvasRenderingContext2D, o: Extract<Obj, { kind: "text" }>): void {
		const lines = o.text.split("\n");
		const lh = o.size * LINE_HEIGHT;
		ctx.save();
		ctx.font = this.textFont(o.size);
		ctx.textBaseline = "middle";
		if (o.bg) {
			const box = this.textBox(ctx, o);
			ctx.fillStyle = o.color;
			roundRectPath(ctx, box.x, box.y, box.w, box.h, o.size * 0.3);
			ctx.fill();
			ctx.fillStyle = inkOn(o.color);
			lines.forEach((l, i) => ctx.fillText(l, o.x, o.y + i * lh + lh / 2));
		} else {
			ctx.lineJoin = "round";
			ctx.lineWidth = Math.max(2, o.size / 7);
			ctx.strokeStyle = outlineFor(o.color);
			ctx.fillStyle = o.color;
			lines.forEach((l, i) => {
				ctx.strokeText(l, o.x, o.y + i * lh + lh / 2);
				ctx.fillText(l, o.x, o.y + i * lh + lh / 2);
			});
		}
		ctx.restore();
	}

	/** A numbered marker: a filled circle with a white ring and the number. */
	private paintStep(ctx: CanvasRenderingContext2D, o: Extract<Obj, { kind: "step" }>): void {
		const r = o.size;
		ctx.save();
		ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
		ctx.shadowBlur = r * 0.35;
		ctx.shadowOffsetY = r * 0.08;
		ctx.fillStyle = o.color;
		ctx.beginPath();
		ctx.arc(o.x, o.y, r, 0, Math.PI * 2);
		ctx.fill();
		ctx.shadowColor = "transparent";
		ctx.lineWidth = Math.max(1.5, r * 0.14);
		ctx.strokeStyle = luminance(o.color) > 200 ? "rgba(0,0,0,0.6)" : "#ffffff";
		ctx.stroke();
		const label = String(o.n);
		ctx.fillStyle = inkOn(o.color);
		ctx.font = `700 ${r * (label.length > 1 ? 0.95 : 1.15)}px ${ANNOTATION_FONT}`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		ctx.fillText(label, o.x, o.y + r * 0.04);
		ctx.restore();
	}

	/** Pixelate the picture under the rectangle: shrink that area to one pixel per cell, then enlarge without smoothing. */
	private paintMosaic(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, o: Extract<Obj, { kind: "mosaic" }>): void {
		const r = normRect(o);
		const x = Math.max(0, Math.floor(r.x));
		const y = Math.max(0, Math.floor(r.y));
		const w = Math.min(base.width, Math.ceil(r.x + r.w)) - x;
		const h = Math.min(base.height, Math.ceil(r.y + r.h)) - y;
		if (w < 1 || h < 1) return;
		const cw = Math.max(1, Math.ceil(w / o.cell));
		const ch = Math.max(1, Math.ceil(h / o.cell));
		let small = this.mosaicCache.get(o)?.base === base ? this.mosaicCache.get(o)!.small : null;
		if (!small) {
			small = newCanvas(base.ownerDocument, cw, ch);
			const sctx = ctx2d(small);
			sctx.imageSmoothingEnabled = true;
			sctx.imageSmoothingQuality = "high";
			sctx.drawImage(base, x, y, w, h, 0, 0, cw, ch);
			this.mosaicCache.set(o, { base, small });
		}
		ctx.save();
		ctx.beginPath();
		ctx.rect(x, y, w, h);
		ctx.clip();
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(small, 0, 0, cw, ch, x, y, cw * o.cell, ch * o.cell);
		ctx.restore();
	}

	private bounds(ctx: CanvasRenderingContext2D, o: Obj): Rect {
		switch (o.kind) {
			case "arrow": {
				const p = o.width * 2;
				const r = normRect({ x: o.x1, y: o.y1, w: o.x2 - o.x1, h: o.y2 - o.y1 });
				return { x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p };
			}
			case "pen":
			case "mosaicPen": {
				let x0 = Infinity;
				let y0 = Infinity;
				let x1 = -Infinity;
				let y1 = -Infinity;
				for (let i = 0; i < o.pts.length; i += 2) {
					x0 = Math.min(x0, o.pts[i]);
					x1 = Math.max(x1, o.pts[i]);
					y0 = Math.min(y0, o.pts[i + 1]);
					y1 = Math.max(y1, o.pts[i + 1]);
				}
				const p = o.width / 2;
				return { x: x0 - p, y: y0 - p, w: x1 - x0 + 2 * p, h: y1 - y0 + 2 * p };
			}
			case "text": {
				const b = this.textBox(ctx, o);
				return { x: b.x, y: b.y, w: b.w, h: b.h };
			}
			case "step":
				return { x: o.x - o.size, y: o.y - o.size, w: 2 * o.size, h: 2 * o.size };
			default:
				return normRect(o);
		}
	}

	/** Control points of an annotation, in image pixels. */
	private handlesOf(ctx: CanvasRenderingContext2D, o: Obj): Handle[] {
		if (o.kind === "arrow") {
			return [
				{ id: "p1", x: o.x1, y: o.y1 },
				{ id: "p2", x: o.x2, y: o.y2 },
			];
		}
		const r = this.bounds(ctx, o);
		const pad = o.kind === "rect" || o.kind === "ellipse" || o.kind === "mosaic" ? 0 : 4 / this.view.scale;
		const L = r.x - pad;
		const T = r.y - pad;
		const R = r.x + r.w + pad;
		const B = r.y + r.h + pad;
		if (o.kind === "text" || o.kind === "step") return [{ id: "se", x: R, y: B }];
		const corners: Handle[] = [
			{ id: "nw", x: L, y: T },
			{ id: "ne", x: R, y: T },
			{ id: "se", x: R, y: B },
			{ id: "sw", x: L, y: B },
		];
		if (isStroke(o)) return corners;
		return [
			...corners,
			{ id: "n", x: (L + R) / 2, y: T },
			{ id: "e", x: R, y: (T + B) / 2 },
			{ id: "s", x: (L + R) / 2, y: B },
			{ id: "w", x: L, y: (T + B) / 2 },
		];
	}

	/** The selected annotation's control point under the pointer, if any. */
	private handleAt(p: Pt): string | null {
		const o = this.selectedObj();
		if (!o) return null;
		const tol = 9 / this.view.scale;
		const ctx = ctx2d(this.canvas);
		let best: string | null = null;
		let bestD = Infinity;
		for (const h of this.handlesOf(ctx, o)) {
			const d = Math.hypot(h.x - p.x, h.y - p.y);
			if (d <= tol && d < bestD) {
				best = h.id;
				bestD = d;
			}
		}
		return best;
	}

	/** An annotation resized by dragging one of its control points by (dx, dy). */
	private resized(o: Obj, handle: string, dx: number, dy: number, keepRatio: boolean): Obj {
		const ctx = ctx2d(this.canvas);
		switch (o.kind) {
			case "arrow": {
				const fixed = handle === "p1" ? { x: o.x2, y: o.y2 } : { x: o.x1, y: o.y1 };
				let p = handle === "p1" ? { x: o.x1 + dx, y: o.y1 + dy } : { x: o.x2 + dx, y: o.y2 + dy };
				if (keepRatio) p = snapAngle(fixed.x, fixed.y, p.x, p.y);
				return handle === "p1" ? { ...o, x1: p.x, y1: p.y } : { ...o, x2: p.x, y2: p.y };
			}
			case "text": {
				const b = this.bounds(ctx, o);
				const k = clamp((b.w + dx) / Math.max(1, b.w), 0.1, 20);
				return { ...o, size: clamp(Math.round(o.size * k), 6, 2000) };
			}
			case "step": {
				const k = clamp((o.size * 2 + dx + dy) / Math.max(1, o.size * 2), 0.1, 20);
				return { ...o, size: clamp(Math.round(o.size * k), 4, 2000) };
			}
			case "pen":
			case "mosaicPen": {
				const b = this.bounds(ctx, o);
				const west = handle.includes("w");
				const north = handle.includes("n");
				const ax = west ? b.x + b.w : b.x;
				const ay = north ? b.y + b.h : b.y;
				let sx = Math.max(0.05, (b.w + (west ? -dx : dx)) / Math.max(1, b.w));
				let sy = Math.max(0.05, (b.h + (north ? -dy : dy)) / Math.max(1, b.h));
				if (keepRatio) sx = sy = Math.max(sx, sy);
				const pts = o.pts.map((v, i) => (i % 2 === 0 ? ax + (v - ax) * sx : ay + (v - ay) * sy));
				return { ...o, pts };
			}
			default: {
				const r = normRect(o);
				let L = r.x;
				let T = r.y;
				let R = r.x + r.w;
				let B = r.y + r.h;
				if (handle.includes("w")) L += dx;
				if (handle.includes("e")) R += dx;
				if (handle.includes("n")) T += dy;
				if (handle.includes("s")) B += dy;
				if (keepRatio && handle.length === 2 && r.w > 0 && r.h > 0) {
					// corner with Shift: keep the shape, measured from the opposite corner
					const k = Math.max(Math.abs(R - L) / r.w, Math.abs(B - T) / r.h);
					const w = r.w * k;
					const h = r.h * k;
					if (handle.includes("w")) L = R - w;
					else R = L + w;
					if (handle.includes("n")) T = B - h;
					else B = T + h;
				}
				const n = normRect({ x: L, y: T, w: R - L, h: B - T });
				return { ...o, x: n.x, y: n.y, w: Math.max(2, n.w), h: Math.max(2, n.h) };
			}
		}
	}

	private moved(o: Obj, dx: number, dy: number): Obj {
		if (o.kind === "arrow") return { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy };
		if (isStroke(o)) return { ...o, pts: o.pts.map((v, i) => v + (i % 2 === 0 ? dx : dy)) };
		return { ...o, x: o.x + dx, y: o.y + dy };
	}

	// ── pointer interaction ────────────────────────────────────────────

	private toImage(e: { clientX: number; clientY: number }, clampToImage = true): Pt {
		const r = this.canvas.getBoundingClientRect();
		const b = this.state.base;
		const x = (e.clientX - r.left - this.view.x) / this.view.scale;
		const y = (e.clientY - r.top - this.view.y) / this.view.scale;
		return clampToImage ? { x: clamp(x, 0, b.width), y: clamp(y, 0, b.height) } : { x, y };
	}

	private hit(x: number, y: number): number {
		const ctx = ctx2d(this.canvas);
		const tol = 8 / this.view.scale;
		for (let i = this.state.objs.length - 1; i >= 0; i--) {
			const o = this.state.objs[i];
			if (o.kind === "arrow") {
				if (distToSegment(x, y, o.x1, o.y1, o.x2, o.y2) <= Math.max(tol, o.width)) return i;
				continue;
			}
			if (isStroke(o)) {
				const p = o.pts;
				const reach = Math.max(tol, o.width / 2);
				if (p.length === 2 && Math.hypot(x - p[0], y - p[1]) <= reach) return i;
				for (let k = 0; k + 3 < p.length; k += 2) if (distToSegment(x, y, p[k], p[k + 1], p[k + 2], p[k + 3]) <= reach) return i;
				continue;
			}
			if (o.kind === "step") {
				if (Math.hypot(x - o.x, y - o.y) <= o.size + tol) return i;
				continue;
			}
			const r = this.bounds(ctx, o);
			if (x >= r.x - tol && x <= r.x + r.w + tol && y >= r.y - tol && y <= r.y + r.h + tol) return i;
		}
		return -1;
	}

	private updateCursor(p?: Pt): void {
		if (!this.canvas) return;
		let cursor = "crosshair";
		if (this.drag?.mode === "pan") cursor = "grabbing";
		else if (this.spaceDown) cursor = "grab";
		else if (this.drag?.mode === "move") cursor = "move";
		else if (this.drag?.mode === "handle") cursor = HANDLE_CURSORS[this.drag.handle] ?? "crosshair";
		else if (p && this.tool !== "crop") {
			const h = this.handleAt(p);
			if (h) cursor = HANDLE_CURSORS[h] ?? "crosshair";
			else if (this.tool === "select") cursor = this.hit(p.x, p.y) >= 0 ? "move" : "default";
			else if (this.tool === "text") cursor = "text";
		} else if (this.tool === "select") cursor = "default";
		else if (this.tool === "text") cursor = "text";
		this.canvas.setCssStyles({ cursor });
	}

	/** Fingers on the picture, and the view when the second one touched it. */
	private fingers = new Map<number, Pt>();
	private pinch: { d: number; ix: number; iy: number; scale: number } | null = null;

	/** Middle of the first two fingers (in the stage) and their distance. */
	private spread(): Pt & { d: number } {
		const [a, b] = Array.from(this.fingers.values());
		const r = this.stage.getBoundingClientRect();
		return { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
	}

	/** A second finger: zoom and pan instead of what the first one had begun. */
	private startPinch(): void {
		if (this.cropDrag) {
			this.cropRect = this.cropDrag.orig;
			this.cropDrag = null;
		}
		if (this.textAt && !this.textInput.value) this.cancelText();
		this.draft = null;
		this.live = null;
		this.drag = null;
		const s = this.spread();
		this.pinch = { d: s.d, ix: (s.x - this.view.x) / this.view.scale, iy: (s.y - this.view.y) / this.view.scale, scale: this.view.scale };
		this.render();
		this.updateOverlays();
	}

	private movePinch(p: NonNullable<ImageEditorModal["pinch"]>): void {
		const s = this.spread();
		const scale = clamp((p.scale * s.d) / p.d, MIN_ZOOM, MAX_ZOOM);
		this.view = { scale, x: s.x - p.ix * scale, y: s.y - p.iy * scale };
		this.fitted = false;
		this.clampView();
		this.render();
		this.updateOverlays();
	}

	private onDown(e: PointerEvent): void {
		if (this.busy) return;
		if (e.pointerType === "touch") {
			if (e.isPrimary) this.fingers.clear(); // the first finger: nothing else can still be down
			this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (this.fingers.size > 1) {
				e.preventDefault();
				this.stage.setPointerCapture(e.pointerId);
				if (this.fingers.size === 2) this.startPinch();
				return;
			}
		}
		const target = e.target as HTMLElement;
		if (target === this.textInput) return;
		// pan: middle button, or hold Space
		if (e.button === 1 || (e.button === 0 && this.spaceDown)) {
			e.preventDefault();
			this.stage.setPointerCapture(e.pointerId);
			this.drag = { mode: "pan", sx: e.clientX, sy: e.clientY, vx: this.view.x, vy: this.view.y };
			this.updateCursor();
			return;
		}
		if (e.button !== 0) return;
		if (this.tool === "crop") {
			this.startCropDrag(e, target);
			return;
		}
		if (target !== this.canvas) return;
		if (this.textAt) this.commitText();
		const p = this.toImage(e, false);
		this.stage.setPointerCapture(e.pointerId);

		// a control point of the selected annotation (works with any tool)
		const handle = this.handleAt(p);
		const sel = this.selectedObj();
		if (handle && sel) {
			this.drag = { mode: "handle", x: p.x, y: p.y, orig: sel, handle };
			this.updateCursor(p);
			return;
		}

		const c = this.toImage(e);
		const color = this.color;
		switch (this.tool) {
			case "select": {
				this.selected = this.hit(p.x, p.y);
				const o = this.selectedObj();
				if (o) this.drag = { mode: "move", x: p.x, y: p.y, orig: o };
				this.refreshButtons();
				this.updateCursor(p);
				this.render();
				return;
			}
			case "arrow":
				this.draft = { kind: "arrow", x1: c.x, y1: c.y, x2: c.x, y2: c.y, color, width: this.strokeWidth() };
				break;
			case "rect":
				this.draft = { kind: "rect", x: c.x, y: c.y, w: 0, h: 0, color, width: this.strokeWidth() };
				break;
			case "ellipse":
				this.draft = { kind: "ellipse", x: c.x, y: c.y, w: 0, h: 0, color, width: this.strokeWidth() };
				break;
			case "pen":
				this.draft = { kind: "pen", pts: [c.x, c.y], color, width: this.strokeWidth(), highlight: false };
				break;
			case "highlighter":
				this.draft = { kind: "pen", pts: [c.x, c.y], color, width: this.highlightWidth(), highlight: true };
				break;
			case "step":
				this.draft = { kind: "step", x: c.x, y: c.y, n: this.nextStep(), color, size: this.stepSize() };
				break;
			case "mosaic":
				this.draft =
					this.mosaicMode === "brush"
						? { kind: "mosaicPen", pts: [c.x, c.y], width: this.mosaicBrushWidth(), cell: this.mosaicCell() }
						: { kind: "mosaic", x: c.x, y: c.y, w: 0, h: 0, cell: this.mosaicCell() };
				break;
			case "text":
				e.preventDefault(); // keep the focus in the text box that opens now
				this.stage.releasePointerCapture(e.pointerId);
				this.startText(c.x, c.y, -1);
				return;
		}
		this.selected = -1;
		this.drag = { mode: "draw", x: c.x, y: c.y };
		this.render();
	}

	private onMove(e: PointerEvent): void {
		if (this.fingers.has(e.pointerId)) this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (this.pinch) {
			if (this.fingers.size === 2) this.movePinch(this.pinch);
			return;
		}
		if (this.cropDrag) {
			this.dragCrop(e);
			return;
		}
		const d = this.drag;
		const brush = this.tool === "mosaic" && this.mosaicMode === "brush" && d?.mode !== "pan";
		this.hoverPt = brush ? this.toImage(e, false) : null;
		if (!d) {
			if (e.target === this.canvas) this.updateCursor(this.toImage(e, false));
			if (brush) this.render();
			return;
		}
		if (d.mode === "pan") {
			this.view.x = d.vx + e.clientX - d.sx;
			this.view.y = d.vy + e.clientY - d.sy;
			this.fitted = false;
			this.clampView();
			this.render();
			this.updateOverlays();
			return;
		}
		if (d.mode === "move" || d.mode === "handle") {
			const p = this.toImage(e, false);
			const obj = d.mode === "move" ? this.moved(d.orig, p.x - d.x, p.y - d.y) : this.resized(d.orig, d.handle, p.x - d.x, p.y - d.y, e.shiftKey);
			this.live = { index: this.selected, obj };
			this.render();
			return;
		}
		const p = this.toImage(e);
		const o = this.draft;
		if (!o) return;
		switch (o.kind) {
			case "arrow": {
				const q = e.shiftKey ? snapAngle(o.x1, o.y1, p.x, p.y) : p;
				this.draft = { ...o, x2: q.x, y2: q.y };
				break;
			}
			case "rect":
			case "ellipse":
			case "mosaic": {
				let w = p.x - d.x;
				let h = p.y - d.y;
				if (e.shiftKey && o.kind !== "mosaic") {
					const m = Math.max(Math.abs(w), Math.abs(h));
					w = Math.sign(w || 1) * m;
					h = Math.sign(h || 1) * m;
				}
				this.draft = { ...o, w, h };
				break;
			}
			case "pen":
			case "mosaicPen": {
				if (e.shiftKey) {
					// straight line from the starting point
					this.draft = { ...o, pts: [o.pts[0], o.pts[1], p.x, p.y] };
				} else {
					// all positions since the last event (fast strokes stay round); the draft's list is its own
					const min = 1.5 / this.view.scale;
					const steps = e.getCoalescedEvents?.() ?? [];
					for (const step of steps.length ? steps : [e]) {
						const q = this.toImage(step);
						const n = o.pts.length;
						if (Math.hypot(q.x - o.pts[n - 2], q.y - o.pts[n - 1]) >= min) o.pts.push(q.x, q.y);
					}
				}
				break;
			}
			case "step":
				this.draft = { ...o, x: p.x, y: p.y };
				break;
		}
		this.render();
	}

	private onUp(e: PointerEvent): void {
		this.fingers.delete(e.pointerId);
		if (this.pinch) {
			// the finger that stays down does nothing until it is lifted too
			if (!this.fingers.size) this.pinch = null;
			return;
		}
		if (this.cropDrag) {
			this.endCropDrag();
			return;
		}
		const d = this.drag;
		this.drag = null;
		if (!d) return;
		if (d.mode === "pan") {
			this.updateCursor();
			return;
		}
		if (d.mode === "move" || d.mode === "handle") {
			const live = this.live;
			this.live = null;
			const p = this.toImage(e, false);
			if (live && Math.hypot(p.x - d.x, p.y - d.y) * this.view.scale > 0.5) {
				this.push({ base: this.state.base, objs: this.state.objs.map((x, i) => (i === live.index ? live.obj : x)) });
			} else this.render();
			this.updateCursor(p);
			return;
		}
		const o = this.draft;
		this.draft = null;
		if (!o) return;
		const s = this.view.scale;
		let keep: boolean;
		switch (o.kind) {
			case "arrow":
				keep = Math.hypot(o.x2 - o.x1, o.y2 - o.y1) * s > 4;
				break;
			case "pen":
			case "mosaicPen":
				keep = true; // a click leaves a dot
				break;
			case "step":
			case "text":
				keep = true;
				break;
			default:
				keep = Math.abs(o.w) * s > 3 && Math.abs(o.h) * s > 3;
		}
		if (!keep) {
			this.render();
			return;
		}
		const obj = o.kind === "rect" || o.kind === "ellipse" || o.kind === "mosaic" ? { ...o, ...normRect(o) } : o;
		this.push({ base: this.state.base, objs: [...this.state.objs, obj] });
		// the new annotation stays selected, so it can be adjusted right away
		this.selected = this.state.objs.length - 1;
		this.refreshButtons();
		if (this.tool === "step") this.setStatus(this.toolHint());
		this.render();
	}

	private onDoubleClick(e: MouseEvent): void {
		if (this.tool === "crop" || (e.target !== this.canvas && e.target !== this.stage)) return;
		const p = this.toImage(e, false);
		const i = this.hit(p.x, p.y);
		const o = i >= 0 ? this.state.objs[i] : null;
		if (o?.kind === "text") this.startText(o.x, o.y, i);
	}

	// ── text ───────────────────────────────────────────────────────────

	private startText(x: number, y: number, editIndex: number): void {
		const existing = editIndex >= 0 ? this.state.objs[editIndex] : null;
		this.textAt = { x, y, editIndex };
		this.textInput.value = existing?.kind === "text" ? existing.text : "";
		this.textInput.removeClass("nis-hidden");
		this.selected = editIndex;
		this.restyleTextInput();
		this.refreshButtons();
		this.render();
		this.textInput.focus();
	}

	/** Place and size the text box like the text it will become (font, color, background, zoom). */
	private restyleTextInput(): void {
		const at = this.textAt;
		if (!at || !this.textInput) return;
		const existing = at.editIndex >= 0 ? this.state.objs[at.editIndex] : null;
		const ex = existing?.kind === "text" ? existing : null;
		const size = ex ? ex.size : this.textSize();
		const color = ex ? ex.color : this.color;
		const bg = ex ? ex.bg : this.textBg;
		const s = this.view.scale;
		const px = Math.max(12, size * s);
		const ctx = ctx2d(this.canvas);
		ctx.save();
		ctx.font = this.textFont(px);
		const lines = (this.textInput.value || this.textInput.placeholder).split("\n");
		const w = Math.max(...lines.map((l) => ctx.measureText(l).width));
		ctx.restore();
		const pad = bg ? px * 0.35 : 4;
		this.textInput.setCssStyles({
			left: `${this.view.x + at.x * s - pad}px`,
			top: `${this.view.y + at.y * s - pad}px`,
			fontSize: `${px}px`,
			fontFamily: ANNOTATION_FONT,
			lineHeight: String(LINE_HEIGHT),
			width: `${Math.ceil(w + 2 * pad + px)}px`,
			height: `${Math.ceil(lines.length * px * LINE_HEIGHT + 2 * pad + 2)}px`,
			padding: `${pad}px`,
			color: bg ? inkOn(color) : color,
			backgroundColor: bg ? color : "",
		});
		this.textInput.toggleClass("has-bg", bg);
	}

	private commitText(): void {
		const at = this.textAt;
		if (!at) return;
		this.textAt = null;
		this.textInput.addClass("nis-hidden");
		const text = this.textInput.value.replace(/\s+$/, "").replace(/^\n+/, "");
		const objs = [...this.state.objs];
		const old = at.editIndex >= 0 ? objs[at.editIndex] : null;
		if (old?.kind === "text") {
			if (text === old.text) {
				this.render();
				return;
			}
			if (text) objs[at.editIndex] = { ...old, text };
			else {
				objs.splice(at.editIndex, 1);
				this.selected = -1;
			}
			this.push({ base: this.state.base, objs });
		} else {
			if (!text.trim()) {
				this.selected = -1;
				this.render();
				return;
			}
			objs.push({ kind: "text", x: at.x, y: at.y, text, color: this.color, size: this.textSize(), bg: this.textBg });
			this.push({ base: this.state.base, objs });
			this.selected = objs.length - 1;
		}
		this.refreshButtons();
		this.render();
	}

	private cancelText(): void {
		this.textAt = null;
		this.textInput.addClass("nis-hidden");
		this.render();
	}

	// ── selection edits ────────────────────────────────────────────────

	private deleteSelected(): void {
		if (this.selected < 0) return;
		const objs = this.state.objs.filter((_, i) => i !== this.selected);
		this.selected = -1;
		this.push({ base: this.state.base, objs });
		this.refreshButtons();
		this.setStatus(this.toolHint());
	}

	/** The state made by the last arrow-key press, and when: a run of presses is one undo step. */
	private nudged: { state: State; at: number } | null = null;

	/** Move the selected annotation with the arrow keys, by (dx, dy) pixels as seen on screen. */
	private nudge(dx: number, dy: number): void {
		const o = this.selectedObj();
		if (!o || this.tool === "crop" || this.drag) return;
		const step = Math.max(1, Math.round(1 / this.view.scale));
		const index = this.selected;
		const next = this.moved(o, dx * step, dy * step);
		const state: State = { base: this.state.base, objs: this.state.objs.map((x, i) => (i === index ? next : x)) };
		const now = Date.now();
		if (this.nudged?.state === this.state && now - this.nudged.at < 800) {
			this.history[this.index] = state;
			this.render();
		} else this.push(state);
		this.nudged = { state, at: now };
	}

	/** Change the selected annotation's color, size or text background from the toolbar. */
	private applyToSelection(change: { color?: string; size?: boolean; bg?: boolean }): void {
		const o = this.selectedObj();
		if (!o || this.tool === "crop") return;
		let next: Obj = o;
		if (change.color && o.kind !== "mosaic" && o.kind !== "mosaicPen") next = { ...next, color: change.color } as Obj;
		if (change.size) {
			if (next.kind === "arrow" || next.kind === "rect" || next.kind === "ellipse") next = { ...next, width: this.strokeWidth() };
			else if (next.kind === "pen") next = { ...next, width: next.highlight ? this.highlightWidth() : this.strokeWidth() };
			else if (next.kind === "text") next = { ...next, size: this.textSize() };
			else if (next.kind === "step") next = { ...next, size: this.stepSize() };
			else if (next.kind === "mosaic") next = { ...next, cell: this.mosaicCell() };
			else if (next.kind === "mosaicPen") next = { ...next, width: this.mosaicBrushWidth(), cell: this.mosaicCell() };
		}
		if (change.bg !== undefined && next.kind === "text") next = { ...next, bg: change.bg };
		if (next === o) return;
		const index = this.selected;
		this.push({ base: this.state.base, objs: this.state.objs.map((x, i) => (i === index ? next : x)) });
		this.selected = index;
		this.render();
	}

	// ── crop / rotate / flip (bake annotations into a new base) ───────

	private flatten(): HTMLCanvasElement {
		const b = this.state.base;
		const c = newCanvas(b.ownerDocument, b.width, b.height);
		this.paint(ctx2d(c), b, this.state.objs);
		return c;
	}

	// ── crop box ───────────────────────────────────────────────────────

	private fullRect(): Rect {
		return { x: 0, y: 0, w: this.state.base.width, h: this.state.base.height };
	}

	private isFullCrop(): boolean {
		const r = this.cropRect;
		const { width: W, height: H } = this.state.base;
		return !!r && r.x < 0.5 && r.y < 0.5 && r.w > W - 1 && r.h > H - 1;
	}

	/** Entering crop mode: the box starts as the whole picture, ready to be dragged in from any side. */
	private enterCrop(): void {
		this.cropRect = this.fullRect();
		this.cropRatio = null;
		this.cropRatioKey = "free";
		this.updateCrop();
	}

	private exitCrop(): void {
		this.cropRect = null;
		this.cropDrag = null;
		this.updateCrop();
	}

	/** After the picture changed size (rotate, undo…), start the box again from the whole picture. */
	private resetCropBox(): void {
		if (this.tool !== "crop") return;
		this.cropRect = this.fullRect();
		if (this.cropRatio) this.setCropRatio(this.cropRatioKey);
		this.updateCrop();
	}

	private ratioOf(key: string): number | null {
		if (key === "free") return null;
		if (key === "original") return this.state.base.width / this.state.base.height;
		const [a, b] = key.split(":").map(Number);
		return a > 0 && b > 0 ? a / b : null;
	}

	/** Pick a fixed proportion: the largest box of that shape that fits, centred where the box is now. */
	private setCropRatio(key: string): void {
		this.cropRatioKey = key;
		this.cropRatio = this.ratioOf(key);
		const ratio = this.cropRatio;
		const r = this.cropRect ?? this.fullRect();
		if (ratio) {
			const { width: W, height: H } = this.state.base;
			let w = W;
			let h = W / ratio;
			if (h > H) {
				h = H;
				w = H * ratio;
			}
			const cx = r.x + r.w / 2;
			const cy = r.y + r.h / 2;
			this.cropRect = { x: clamp(cx - w / 2, 0, W - w), y: clamp(cy - h / 2, 0, H - h), w, h };
		}
		this.updateCrop();
	}

	/** Place the crop box (an element over the canvas, so its handles may stick out past the picture). */
	private updateCrop(): void {
		if (!this.cropBox) return;
		const r = this.cropRect;
		this.cropBox.toggleClass("nis-hidden", !r);
		if (!r) return;
		const s = this.view.scale;
		this.cropBox.setCssStyles({
			left: `${this.view.x + r.x * s}px`,
			top: `${this.view.y + r.y * s}px`,
			width: `${r.w * s}px`,
			height: `${r.h * s}px`,
		});
		this.cropBox.toggleClass("is-locked", this.cropRatio !== null);
		this.cropBox.toggleClass("is-full", this.isFullCrop());
		this.cropBox.toggleClass("is-dragging", !!this.cropDrag?.moved);
		this.cropSizeEl.setText(`${Math.round(r.w)} × ${Math.round(r.h)}`);
		for (const [key, b] of this.ratioBtns) b.toggleClass("is-active", key === this.cropRatioKey);
	}

	private startCropDrag(e: PointerEvent, target: HTMLElement): void {
		const r = this.cropRect ?? this.fullRect();
		const handle = target.dataset?.handle as CropHandle | undefined;
		let mode: CropHandle;
		if (handle) mode = handle;
		else if (target === this.cropBox && !this.isFullCrop()) mode = "move";
		else mode = "new"; // on the picture outside the box (or anywhere while the box is the whole picture)
		e.preventDefault();
		this.stage.setPointerCapture(e.pointerId);
		const start = mode === "new" ? this.toImage(e) : this.toImage(e, false);
		this.cropDrag = { handle: mode, start, orig: { ...r }, moved: false };
	}

	private dragCrop(e: PointerEvent): void {
		const d = this.cropDrag;
		if (!d) return;
		const { width: W, height: H } = this.state.base;
		const p = d.handle === "new" ? this.toImage(e) : this.toImage(e, false);
		const dx = p.x - d.start.x;
		const dy = p.y - d.start.y;
		const s = this.view.scale;
		if (!d.moved && Math.hypot(dx, dy) * s < 3) return;
		d.moved = true;
		const o = d.orig;
		const min = Math.min(W, H, Math.max(2, 24 / s));
		const corner = d.handle.length === 2;
		// a fixed proportion, or Shift: corners keep the box's shape, a new box is square
		let ratio = this.cropRatio;
		if (!ratio && e.shiftKey) ratio = corner ? o.w / o.h : d.handle === "new" ? 1 : null;
		let r: Rect;
		switch (d.handle) {
			case "move":
				r = { ...o, x: clamp(o.x + dx, 0, W - o.w), y: clamp(o.y + dy, 0, H - o.h) };
				break;
			case "new":
				r = this.boxFrom(d.start.x, d.start.y, p.x, p.y, ratio, 1);
				break;
			case "n": {
				const y = clamp(o.y + dy, 0, o.y + o.h - min);
				r = { x: o.x, y, w: o.w, h: o.y + o.h - y };
				break;
			}
			case "s":
				r = { ...o, h: clamp(o.y + o.h + dy, o.y + min, H) - o.y };
				break;
			case "w": {
				const x = clamp(o.x + dx, 0, o.x + o.w - min);
				r = { x, y: o.y, w: o.x + o.w - x, h: o.h };
				break;
			}
			case "e":
				r = { ...o, w: clamp(o.x + o.w + dx, o.x + min, W) - o.x };
				break;
			default: {
				// corner: the opposite corner stays put
				const west = d.handle.includes("w");
				const north = d.handle.includes("n");
				const ax = west ? o.x + o.w : o.x;
				const ay = north ? o.y + o.h : o.y;
				const px = (west ? o.x : o.x + o.w) + dx;
				const py = (north ? o.y : o.y + o.h) + dy;
				r = this.boxFrom(ax, ay, px, py, ratio, min, west ? -1 : 1, north ? -1 : 1);
			}
		}
		this.cropRect = r;
		this.updateCrop();
	}

	private endCropDrag(): void {
		const d = this.cropDrag;
		this.cropDrag = null;
		const s = this.view.scale;
		// a click (or a tiny box) outside the box keeps the box as it was
		if (d && d.handle === "new" && (!d.moved || !this.cropRect || this.cropRect.w * s < 6 || this.cropRect.h * s < 6)) {
			this.cropRect = d.orig;
		}
		this.updateCrop();
	}

	/** A box from a fixed corner (ax, ay) towards (px, py), kept inside the picture, optionally with a fixed proportion. */
	private boxFrom(ax: number, ay: number, px: number, py: number, ratio: number | null, min: number, fx?: 1 | -1, fy?: 1 | -1): Rect {
		const { width: W, height: H } = this.state.base;
		const sx = fx ?? (px >= ax ? 1 : -1);
		const sy = fy ?? (py >= ay ? 1 : -1);
		const maxW = sx > 0 ? W - ax : ax;
		const maxH = sy > 0 ? H - ay : ay;
		let w = clamp((px - ax) * sx, Math.min(min, maxW), maxW);
		let h = clamp((py - ay) * sy, Math.min(min, maxH), maxH);
		if (ratio) {
			if (w / h > ratio) w = h * ratio;
			else h = w / ratio;
			if (w < min || h < min) {
				const k = Math.max(min / w, min / h);
				w = Math.min(w * k, maxW);
				h = Math.min(h * k, maxH);
				if (w / h > ratio) w = h * ratio;
				else h = w / ratio;
			}
		}
		return { x: sx > 0 ? ax : ax - w, y: sy > 0 ? ay : ay - h, w, h };
	}

	private applyCrop(): void {
		const r = this.cropRect;
		if (!r) return;
		if (this.isFullCrop()) {
			this.setTool(this.prevTool);
			return;
		}
		const flat = this.flatten();
		const x = Math.round(r.x);
		const y = Math.round(r.y);
		const w = Math.max(1, Math.round(r.w));
		const h = Math.max(1, Math.round(r.h));
		const c = newCanvas(flat.ownerDocument, w, h);
		ctx2d(c).drawImage(flat, x, y, w, h, 0, 0, w, h);
		this.cropRect = null;
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.setTool(this.prevTool);
		this.fitView();
		this.render();
		this.updateOverlays();
	}

	/** Leave crop mode without changing the picture. */
	private cancelCrop(): void {
		if (this.tool === "crop") this.setTool(this.prevTool);
	}

	private rotate(dir: 1 | -1): void {
		if (this.textAt) this.commitText();
		const flat = this.flatten();
		const c = newCanvas(flat.ownerDocument, flat.height, flat.width);
		const ctx = ctx2d(c);
		ctx.translate(c.width / 2, c.height / 2);
		ctx.rotate((dir * Math.PI) / 2);
		ctx.drawImage(flat, -flat.width / 2, -flat.height / 2);
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.resetCropBox();
		this.fitView();
		this.render();
		this.updateOverlays();
	}

	private flip(): void {
		if (this.textAt) this.commitText();
		const flat = this.flatten();
		const c = newCanvas(flat.ownerDocument, flat.width, flat.height);
		const ctx = ctx2d(c);
		ctx.translate(c.width, 0);
		ctx.scale(-1, 1);
		ctx.drawImage(flat, 0, 0);
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.resetCropBox();
	}

	// ── copy & save ────────────────────────────────────────────────────

	/** Copy the edited picture (full size) to the clipboard, e.g. to paste it into a chat. */
	private async copyResult(): Promise<void> {
		if (this.textAt) this.commitText();
		try {
			await copyCanvas(this.flatten());
			this.setStatus(t("copied"));
		} catch (err) {
			console.error("Image Studio: copy failed", err);
			this.setStatus(t("copyFailed"), true);
		}
	}

	private async save(): Promise<void> {
		if (this.busy) return;
		if (this.textAt) this.commitText();
		if (!this.dirty) {
			this.close();
			return;
		}
		this.busy = true;
		this.saveBtn.setAttr("disabled", "true");
		try {
			const image = await encodePicture(this.flatten(), this.exportOptions);
			await this.onSave(image, (text) => this.setStatus(text));
			this.close();
		} catch (err) {
			this.setStatus(err instanceof Error ? err.message : String(err), true);
		} finally {
			this.busy = false;
			this.saveBtn?.removeAttribute("disabled");
		}
	}
}
