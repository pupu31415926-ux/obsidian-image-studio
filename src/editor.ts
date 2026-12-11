import { App, Modal, setIcon } from "obsidian";
import { t } from "./i18n";

/*
 * A small raster editor: crop, rotate, flip, and annotations (arrow, rectangle, text, mosaic).
 *
 * Model: a base canvas (the picture) plus a list of annotation objects in image pixels.
 * Annotations stay editable (select, move, delete) until a crop / rotate / flip, which bakes
 * them into a new base canvas. Every change pushes an immutable state, so undo / redo is a
 * matter of moving through the history.
 */

type Tool = "select" | "crop" | "arrow" | "rect" | "text" | "mosaic";

type Obj =
	| { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
	| { kind: "rect"; x: number; y: number; w: number; h: number; color: string; width: number }
	| { kind: "text"; x: number; y: number; text: string; color: string; size: number }
	| { kind: "mosaic"; x: number; y: number; w: number; h: number; cell: number };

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

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

export interface EditedImage {
	data: ArrayBuffer;
	mime: string;
	ext: string;
}

/** Saving is done by the caller (upload or write to the vault); it throws to report a failure. */
export type SaveHandler = (image: EditedImage, setStatus: (text: string) => void) => Promise<void>;

/** Icons drawn by the plugin (registered with addIcon on load), so they never depend on Obsidian's icon set. */
export const EDITOR_ICONS: Record<string, string> = {
	"nis-mosaic":
		'<rect x="10" y="10" width="80" height="80" rx="8" fill="none" stroke="currentColor" stroke-width="8"/>' +
		'<path d="M10 37h80M10 63h80M37 10v80M63 10v80" fill="none" stroke="currentColor" stroke-width="6"/>' +
		'<path d="M14 14h23v23H14zM63 14h23v23H63zM37 37h26v26H37zM14 63h23v23H14zM63 63h23v23H63z" fill="currentColor" opacity="0.55"/>',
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
	const k = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
	return Math.hypot(px - (x1 + k * dx), py - (y1 + k * dy));
}

/** Contrasting outline for text, so it stays readable on any picture. */
function outlineFor(color: string): string {
	const n = parseInt(color.slice(1), 16);
	const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
	return lum > 150 ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.9)";
}

export class ImageEditorModal extends Modal {
	private history: State[] = [];
	private index = -1;
	private tool: Tool = "arrow";
	private color = COLORS[0];
	private sizeLevel = 1;
	private canvas!: HTMLCanvasElement;
	private stage!: HTMLDivElement;
	private statusEl!: HTMLDivElement;
	private textInput!: HTMLInputElement;
	private cropBox!: HTMLDivElement;
	private cropGroup!: HTMLDivElement;
	private cropSizeEl!: HTMLSpanElement;
	private ratioBtns = new Map<string, HTMLButtonElement>();
	private colorGroup!: HTMLDivElement;
	private sizeGroup!: HTMLDivElement;
	private infoEl!: HTMLDivElement;
	private toolBtns = new Map<Tool, HTMLButtonElement>();
	private colorBtns: HTMLButtonElement[] = [];
	private sizeBtns: HTMLButtonElement[] = [];
	private undoBtn!: HTMLButtonElement;
	private redoBtn!: HTMLButtonElement;
	private saveBtn!: HTMLButtonElement;
	private scale = 1;
	private draft: Obj | null = null;
	private cropRect: Rect | null = null;
	private cropRatio: number | null = null;
	private cropRatioKey = "free";
	private cropDrag: { handle: CropHandle; start: Pt; orig: Rect; moved: boolean } | null = null;
	private prevTool: Tool = "arrow";
	private accent = "#7c5cff";
	private selected = -1;
	private drag: { mode: "draw" | "move"; x: number; y: number; orig?: Obj } | null = null;
	private textAt: { x: number; y: number; editIndex: number } | null = null;
	private busy = false;
	private escArmed = false;
	private resizeObs: ResizeObserver | null = null;

	constructor(
		app: App,
		private source: HTMLCanvasElement,
		private format: { mime: string; ext: string },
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
		if (this.history.length > HISTORY_LIMIT) this.history.shift();
		this.index = this.history.length - 1;
		this.escArmed = false;
		this.refreshButtons();
		this.render();
	}

	private undo(): void {
		if (this.index <= 0) return;
		this.index--;
		this.selected = -1;
		this.escArmed = false;
		this.resetCropBox();
		this.refreshButtons();
		this.fit();
	}

	private redo(): void {
		if (this.index >= this.history.length - 1) return;
		this.index++;
		this.selected = -1;
		this.escArmed = false;
		this.resetCropBox();
		this.refreshButtons();
		this.fit();
	}

	get dirty(): boolean {
		return this.index > 0;
	}

	/** Stroke width / text size / mosaic cell, relative to the picture so they look the same on any size. */
	private unit(): number {
		const b = this.state.base;
		return Math.max(1, Math.max(b.width, b.height) / 400) * SIZE_LEVELS[this.sizeLevel];
	}

	// ── UI ─────────────────────────────────────────────────────────────

	onOpen(): void {
		const { contentEl, modalEl } = this;
		modalEl.addClass("nis-editor-modal");
		this.titleEl.setText(t("editorTitle"));
		const doc = contentEl.ownerDocument;

		const base = newCanvas(doc, this.source.width, this.source.height);
		ctx2d(base).drawImage(this.source, 0, 0);
		this.history = [{ base, objs: [] }];
		this.index = 0;

		this.accent = getComputedStyle(modalEl).getPropertyValue("--interactive-accent").trim() || this.accent;

		const bar = contentEl.createDiv({ cls: "nis-ed-toolbar" });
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
		const toolDefs: Array<[Tool, string[], string]> = [
			["select", ["mouse-pointer-2", "mouse-pointer"], t("toolSelect")],
			["crop", ["crop"], t("toolCrop")],
			["arrow", ["move-up-right", "arrow-up-right"], t("toolArrow")],
			["rect", ["square"], t("toolRect")],
			["text", ["type"], t("toolText")],
			["mosaic", ["nis-mosaic"], t("toolMosaic")],
		];
		for (const [tool, icon, label] of toolDefs) {
			this.toolBtns.set(tool, button(tools, icon, label, () => this.setTool(tool)));
		}

		this.colorGroup = group("nis-ed-colors");
		for (const c of COLORS) {
			const b = this.colorGroup.createEl("button", { cls: "nis-ed-swatch", attr: { "aria-label": `${t("color")} ${c}` } });
			// the color sits on an inner element: themes style <button> backgrounds with high specificity
			b.createSpan({ cls: "nis-ed-swatch-color" }).setCssProps({ "--nis-swatch": c });
			b.addEventListener("click", () => {
				this.color = c;
				this.applyToSelection({ color: c });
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
				this.refreshButtons();
			});
			this.sizeBtns.push(b);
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
		this.textInput = this.stage.createEl("input", {
			cls: "nis-ed-text nis-hidden",
			attr: { type: "text", placeholder: t("textPlaceholder") },
		});
		this.cropBox = this.stage.createDiv({ cls: "nis-ed-crop nis-hidden" });
		const grid = this.cropBox.createDiv({ cls: "nis-ed-crop-grid" });
		for (const line of ["v1", "v2", "h1", "h2"]) grid.createDiv({ cls: `nis-ed-crop-line nis-ed-crop-${line}` });
		for (const h of CROP_HANDLES) this.cropBox.createDiv({ cls: "nis-ed-crop-h", attr: { "data-handle": h } });

		const footer = contentEl.createDiv({ cls: "nis-ed-footer" });
		this.statusEl = footer.createDiv({ cls: "nis-ed-status" });
		this.infoEl = footer.createDiv({ cls: "nis-ed-info" });
		const actions = footer.createDiv({ cls: "nis-ed-actions" });
		const cancel = actions.createEl("button", { text: t("cancel") });
		cancel.addEventListener("click", () => this.requestClose());
		this.saveBtn = actions.createEl("button", { cls: "mod-cta", text: t("editSave") });
		this.saveBtn.addEventListener("click", () => void this.save());

		this.stage.addEventListener("pointerdown", (e) => this.onDown(e));
		this.stage.addEventListener("pointermove", (e) => this.onMove(e));
		this.stage.addEventListener("pointerup", (e) => this.onUp(e));
		this.stage.addEventListener("pointercancel", (e) => this.onUp(e));
		// with the pointer captured by the stage, clicks are reported on the stage
		this.stage.addEventListener("dblclick", (e) => this.onDoubleClick(e));
		this.textInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.isComposing) {
				e.preventDefault();
				this.commitText();
			} else if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				this.cancelText();
			}
		});
		this.textInput.addEventListener("blur", () => this.commitText());

		this.registerKeys();
		this.guardClose();
		this.resizeObs = new ResizeObserver(() => this.fit());
		this.resizeObs.observe(this.stage);
		this.setTool("arrow");
		this.refreshButtons();
		this.fit();
	}

	onClose(): void {
		this.resizeObs?.disconnect();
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
		key([], "Delete", () => this.deleteSelected());
		key([], "Backspace", () => this.deleteSelected());
		key([], "Enter", () => {
			if (this.tool === "crop") this.applyCrop();
		});
		const toolKeys: Record<string, Tool> = { v: "select", c: "crop", a: "arrow", r: "rect", t: "text", m: "mosaic" };
		for (const [k, tool] of Object.entries(toolKeys)) key([], k, () => this.setTool(tool));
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
			this.render();
			return;
		}
		this.requestClose();
	}

	private requestClose(): void {
		if (this.dirty && !this.escArmed) {
			this.escArmed = true;
			this.setStatus(t("discardHint"));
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
		this.statusEl.setText(text);
		this.statusEl.toggleClass("mod-error", isError);
	}

	private setTool(tool: Tool): void {
		if (this.textAt) this.commitText();
		if (tool === "crop" && this.tool === "crop") return;
		if (tool === "crop") this.prevTool = this.tool;
		this.tool = tool;
		if (tool === "crop") this.enterCrop();
		else this.exitCrop();
		if (tool !== "select") this.selected = -1;
		this.canvas.toggleClass("is-select", tool === "select");
		this.canvas.toggleClass("is-crop", tool === "crop");
		this.setStatus(tool === "crop" ? t("cropHint") : "");
		this.refreshButtons();
		this.render();
	}

	private refreshButtons(): void {
		for (const [tool, b] of this.toolBtns) b.toggleClass("is-active", tool === this.tool);
		this.colorBtns.forEach((b, i) => b.toggleClass("is-active", COLORS[i] === this.color));
		this.sizeBtns.forEach((b, i) => b.toggleClass("is-active", i === this.sizeLevel));
		const cropping = this.tool === "crop";
		this.colorGroup?.toggleClass("nis-hidden", cropping);
		this.sizeGroup?.toggleClass("nis-hidden", cropping);
		this.cropGroup?.toggleClass("nis-hidden", !cropping);
		const sel = this.tool === "select" ? this.state.objs[this.selected] : undefined;
		// mosaic has no color
		this.colorGroup?.toggleClass("is-inactive", this.tool === "mosaic" || sel?.kind === "mosaic");
		this.undoBtn?.toggleClass("is-disabled", this.index <= 0);
		this.redoBtn?.toggleClass("is-disabled", this.index >= this.history.length - 1);
	}

	// ── layout & drawing ───────────────────────────────────────────────

	private fit(): void {
		if (!this.stage) return;
		const b = this.state.base;
		// leave room around the picture for the crop handles
		const sw = this.stage.clientWidth - 48;
		const sh = this.stage.clientHeight - 48;
		this.scale = Math.max(0.02, Math.min(1, sw / b.width, sh / b.height));
		const win = this.canvas.ownerDocument.defaultView ?? window;
		const dpr = win.devicePixelRatio || 1;
		this.canvas.width = Math.max(1, Math.round(b.width * this.scale * dpr));
		this.canvas.height = Math.max(1, Math.round(b.height * this.scale * dpr));
		this.canvas.setCssStyles({ width: `${b.width * this.scale}px`, height: `${b.height * this.scale}px` });
		this.infoEl?.setText(`${b.width} × ${b.height} px · ${Math.round(this.scale * 100)}%`);
		this.render();
		this.updateCrop();
	}

	private render(): void {
		if (!this.canvas) return;
		const ctx = ctx2d(this.canvas);
		const k = this.canvas.width / this.state.base.width;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
		ctx.setTransform(k, 0, 0, k, 0, 0);
		// the text being edited is shown in the input box instead
		const editing = this.textAt?.editIndex ?? -1;
		const objs = this.state.objs.filter((_, i) => i !== editing);
		if (this.draft) objs.push(this.draft);
		this.paint(ctx, this.state.base, objs);

		if (this.selected >= 0 && this.state.objs[this.selected]) {
			const r = this.bounds(ctx, this.state.objs[this.selected]);
			const pad = 5 / this.scale;
			ctx.save();
			ctx.lineWidth = 1.5 / this.scale;
			ctx.strokeStyle = this.accent;
			ctx.setLineDash([5 / this.scale, 3 / this.scale]);
			ctx.strokeRect(r.x - pad, r.y - pad, r.w + 2 * pad, r.h + 2 * pad);
			ctx.setLineDash([]);
			const k = 7 / this.scale;
			ctx.fillStyle = "#fff";
			for (const [cx, cy] of [
				[r.x - pad, r.y - pad],
				[r.x + r.w + pad, r.y - pad],
				[r.x - pad, r.y + r.h + pad],
				[r.x + r.w + pad, r.y + r.h + pad],
			]) {
				ctx.fillRect(cx - k / 2, cy - k / 2, k, k);
				ctx.strokeRect(cx - k / 2, cy - k / 2, k, k);
			}
			ctx.restore();
		}
	}

	/** Draw the picture with its annotations (also used for export at full size). */
	private paint(ctx: CanvasRenderingContext2D, base: HTMLCanvasElement, objs: Obj[]): void {
		ctx.drawImage(base, 0, 0);
		for (const o of objs) if (o.kind === "mosaic") this.paintMosaic(ctx, base, o);
		for (const o of objs) {
			if (o.kind === "arrow") this.paintArrow(ctx, o);
			else if (o.kind === "rect") {
				const r = normRect(o);
				ctx.save();
				ctx.strokeStyle = o.color;
				ctx.lineWidth = o.width;
				ctx.lineJoin = "round";
				ctx.strokeRect(r.x, r.y, r.w, r.h);
				ctx.restore();
			} else if (o.kind === "text") {
				ctx.save();
				ctx.font = `600 ${o.size}px sans-serif`;
				ctx.textBaseline = "top";
				ctx.lineJoin = "round";
				ctx.lineWidth = Math.max(2, o.size / 7);
				ctx.strokeStyle = outlineFor(o.color);
				ctx.strokeText(o.text, o.x, o.y);
				ctx.fillStyle = o.color;
				ctx.fillText(o.text, o.x, o.y);
				ctx.restore();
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
		const small = newCanvas(base.ownerDocument, cw, ch);
		const sctx = ctx2d(small);
		sctx.imageSmoothingEnabled = true;
		sctx.imageSmoothingQuality = "high";
		sctx.drawImage(base, x, y, w, h, 0, 0, cw, ch);
		ctx.save();
		ctx.imageSmoothingEnabled = false;
		ctx.drawImage(small, 0, 0, cw, ch, x, y, cw * o.cell, ch * o.cell);
		ctx.restore();
		// keep the mosaic inside its rectangle (the last cells may overhang)
		if (cw * o.cell > w || ch * o.cell > h) {
			ctx.save();
			ctx.beginPath();
			ctx.rect(x + w, y, cw * o.cell - w, ch * o.cell);
			ctx.rect(x, y + h, cw * o.cell, ch * o.cell - h);
			ctx.clip();
			ctx.drawImage(base, 0, 0);
			ctx.restore();
		}
	}

	private bounds(ctx: CanvasRenderingContext2D, o: Obj): Rect {
		if (o.kind === "arrow") {
			const p = o.width * 2;
			const r = normRect({ x: o.x1, y: o.y1, w: o.x2 - o.x1, h: o.y2 - o.y1 });
			return { x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p };
		}
		if (o.kind === "text") {
			ctx.save();
			ctx.font = `600 ${o.size}px sans-serif`;
			const w = ctx.measureText(o.text).width;
			ctx.restore();
			return { x: o.x, y: o.y, w, h: o.size * 1.15 };
		}
		return normRect(o);
	}

	// ── pointer interaction ────────────────────────────────────────────

	private toImage(e: { clientX: number; clientY: number }, clampToImage = true): Pt {
		const r = this.canvas.getBoundingClientRect();
		const b = this.state.base;
		const x = ((e.clientX - r.left) / r.width) * b.width;
		const y = ((e.clientY - r.top) / r.height) * b.height;
		return clampToImage ? { x: clamp(x, 0, b.width), y: clamp(y, 0, b.height) } : { x, y };
	}

	private hit(x: number, y: number): number {
		const ctx = ctx2d(this.canvas);
		const tol = 8 / this.scale;
		for (let i = this.state.objs.length - 1; i >= 0; i--) {
			const o = this.state.objs[i];
			if (o.kind === "arrow") {
				if (distToSegment(x, y, o.x1, o.y1, o.x2, o.y2) <= Math.max(tol, o.width)) return i;
				continue;
			}
			const r = this.bounds(ctx, o);
			if (x >= r.x - tol && x <= r.x + r.w + tol && y >= r.y - tol && y <= r.y + r.h + tol) return i;
		}
		return -1;
	}

	private onDown(e: PointerEvent): void {
		if (e.button !== 0 || this.busy) return;
		const target = e.target as HTMLElement;
		if (this.tool === "crop") {
			if (target === this.textInput) return;
			this.startCropDrag(e, target);
			return;
		}
		if (target !== this.canvas) return;
		if (this.textAt) this.commitText();
		const p = this.toImage(e);
		this.stage.setPointerCapture(e.pointerId);
		const u = this.unit();
		switch (this.tool) {
			case "select": {
				this.selected = this.hit(p.x, p.y);
				if (this.selected >= 0) this.drag = { mode: "move", x: p.x, y: p.y, orig: this.state.objs[this.selected] };
				this.refreshButtons();
				this.render();
				return;
			}
			case "arrow":
				this.draft = { kind: "arrow", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: this.color, width: Math.round(3 * u) };
				break;
			case "rect":
				this.draft = { kind: "rect", x: p.x, y: p.y, w: 0, h: 0, color: this.color, width: Math.round(3 * u) };
				break;
			case "mosaic":
				this.draft = { kind: "mosaic", x: p.x, y: p.y, w: 0, h: 0, cell: Math.max(4, Math.round(6 * u)) };
				break;
			case "text":
				e.preventDefault(); // keep the focus in the text box that opens now
				this.stage.releasePointerCapture(e.pointerId);
				this.startText(p.x, p.y, -1);
				return;
		}
		this.drag = { mode: "draw", x: p.x, y: p.y };
	}

	private onMove(e: PointerEvent): void {
		if (this.cropDrag) {
			this.dragCrop(e);
			return;
		}
		if (!this.drag) return;
		const p = this.toImage(e);
		if (this.drag.mode === "draw" && this.draft) {
			if (this.draft.kind === "arrow") this.draft = { ...this.draft, x2: p.x, y2: p.y };
			else if (this.draft.kind !== "text") this.draft = { ...this.draft, w: p.x - this.drag.x, h: p.y - this.drag.y };
		} else if (this.drag.mode === "move" && this.drag.orig) {
			const dx = p.x - this.drag.x;
			const dy = p.y - this.drag.y;
			const o = this.drag.orig;
			const moved: Obj =
				o.kind === "arrow" ? { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy } : { ...o, x: o.x + dx, y: o.y + dy };
			// live preview of the move on the current state (committed on release)
			this.state.objs = this.state.objs.map((x, i) => (i === this.selected ? moved : x));
		}
		this.render();
	}

	private onUp(e: PointerEvent): void {
		if (this.cropDrag) {
			this.endCropDrag();
			return;
		}
		const drag = this.drag;
		this.drag = null;
		if (!drag) return;
		const p = this.toImage(e);
		if (drag.mode === "move" && drag.orig) {
			const moved = this.state.objs[this.selected];
			// restore the pre-move state, then push the move as its own undoable step
			this.state.objs = this.state.objs.map((x, i) => (i === this.selected ? drag.orig! : x));
			if (Math.hypot(p.x - drag.x, p.y - drag.y) > 0.5) {
				this.push({ base: this.state.base, objs: this.state.objs.map((x, i) => (i === this.selected ? moved : x)) });
			} else this.render();
			return;
		}
		const d = this.draft;
		this.draft = null;
		if (!d) return;
		const big =
			d.kind === "arrow" ? Math.hypot(d.x2 - d.x1, d.y2 - d.y1) > 4 : d.kind === "text" || (Math.abs(d.w) > 3 && Math.abs(d.h) > 3);
		if (!big) {
			this.render();
			return;
		}
		const obj = d.kind === "rect" || d.kind === "mosaic" ? { ...d, ...normRect(d) } : d;
		this.push({ base: this.state.base, objs: [...this.state.objs, obj] });
	}

	private onDoubleClick(e: MouseEvent): void {
		if (this.tool === "crop" || (e.target !== this.canvas && e.target !== this.stage)) return;
		const p = this.toImage(e);
		const i = this.hit(p.x, p.y);
		const o = i >= 0 ? this.state.objs[i] : null;
		if (o?.kind === "text") this.startText(o.x, o.y, i);
	}

	// ── text ───────────────────────────────────────────────────────────

	private startText(x: number, y: number, editIndex: number): void {
		const existing = editIndex >= 0 ? this.state.objs[editIndex] : null;
		const size = existing?.kind === "text" ? existing.size : Math.round(16 * this.unit());
		const color = existing?.kind === "text" ? existing.color : this.color;
		this.textAt = { x, y, editIndex };
		this.textInput.value = existing?.kind === "text" ? existing.text : "";
		this.textInput.setCssStyles({
			left: `${this.canvas.offsetLeft + x * this.scale}px`,
			top: `${this.canvas.offsetTop + y * this.scale}px`,
			fontSize: `${Math.max(12, size * this.scale)}px`,
			color,
		});
		this.textInput.removeClass("nis-hidden");
		this.selected = -1;
		this.render();
		this.textInput.focus();
	}

	private commitText(): void {
		const at = this.textAt;
		if (!at) return;
		this.textAt = null;
		this.textInput.addClass("nis-hidden");
		const text = this.textInput.value.trim();
		const objs = [...this.state.objs];
		const old = at.editIndex >= 0 ? objs[at.editIndex] : null;
		if (old?.kind === "text") {
			if (text === old.text) return;
			if (text) objs[at.editIndex] = { ...old, text };
			else objs.splice(at.editIndex, 1);
		} else {
			if (!text) return;
			objs.push({ kind: "text", x: at.x, y: at.y, text, color: this.color, size: Math.round(16 * this.unit()) });
		}
		this.push({ base: this.state.base, objs });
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
	}

	/** Change the selected annotation's color or size from the toolbar. */
	private applyToSelection(change: { color?: string; size?: boolean }): void {
		if (this.tool !== "select" || this.selected < 0) return;
		const o = this.state.objs[this.selected];
		const u = this.unit();
		let next: Obj = o;
		if (change.color && o.kind !== "mosaic") next = { ...o, color: change.color };
		if (change.size) {
			if (o.kind === "arrow" || o.kind === "rect") next = { ...next, width: Math.round(3 * u) } as Obj;
			else if (o.kind === "text") next = { ...next, size: Math.round(16 * u) } as Obj;
			else if (o.kind === "mosaic") next = { ...o, cell: Math.max(4, Math.round(6 * u)) };
		}
		if (next === o) return;
		this.push({ base: this.state.base, objs: this.state.objs.map((x, i) => (i === this.selected ? next : x)) });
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
		this.cropBox.setCssStyles({
			left: `${this.canvas.offsetLeft + r.x * this.scale}px`,
			top: `${this.canvas.offsetTop + r.y * this.scale}px`,
			width: `${r.w * this.scale}px`,
			height: `${r.h * this.scale}px`,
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
		if (!d.moved && Math.hypot(dx, dy) * this.scale < 3) return;
		d.moved = true;
		const o = d.orig;
		const min = Math.min(W, H, Math.max(2, 24 / this.scale));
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
		// a click (or a tiny box) outside the box keeps the box as it was
		if (d && d.handle === "new" && (!d.moved || !this.cropRect || this.cropRect.w * this.scale < 6 || this.cropRect.h * this.scale < 6)) {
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
		this.fit();
	}

	/** Leave crop mode without changing the picture. */
	private cancelCrop(): void {
		if (this.tool === "crop") this.setTool(this.prevTool);
	}

	private rotate(dir: 1 | -1): void {
		const flat = this.flatten();
		const c = newCanvas(flat.ownerDocument, flat.height, flat.width);
		const ctx = ctx2d(c);
		ctx.translate(c.width / 2, c.height / 2);
		ctx.rotate((dir * Math.PI) / 2);
		ctx.drawImage(flat, -flat.width / 2, -flat.height / 2);
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.resetCropBox();
		this.fit();
	}

	private flip(): void {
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

	// ── save ───────────────────────────────────────────────────────────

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
			const flat = this.flatten();
			const blob = await new Promise<Blob>((resolve, reject) =>
				flat.toBlob((b) => (b ? resolve(b) : reject(new Error("Export failed"))), this.format.mime, 0.92),
			);
			const image: EditedImage = { data: await blob.arrayBuffer(), mime: blob.type || this.format.mime, ext: this.format.ext };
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
