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

export interface EditedImage {
	data: ArrayBuffer;
	mime: string;
	ext: string;
}

/** Saving is done by the caller (upload or write to the vault); it throws to report a failure. */
export type SaveHandler = (image: EditedImage, setStatus: (text: string) => void) => Promise<void>;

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
	private cropBar!: HTMLDivElement;
	private toolBtns = new Map<Tool, HTMLButtonElement>();
	private colorBtns: HTMLButtonElement[] = [];
	private sizeBtns: HTMLButtonElement[] = [];
	private undoBtn!: HTMLButtonElement;
	private redoBtn!: HTMLButtonElement;
	private saveBtn!: HTMLButtonElement;
	private scale = 1;
	private draft: Obj | null = null;
	private cropRect: Rect | null = null;
	private selected = -1;
	private drag: { mode: "draw" | "move" | "crop"; x: number; y: number; orig?: Obj } | null = null;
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
		this.refreshButtons();
		this.fit();
	}

	private redo(): void {
		if (this.index >= this.history.length - 1) return;
		this.index++;
		this.selected = -1;
		this.escArmed = false;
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

		const bar = contentEl.createDiv({ cls: "nis-ed-toolbar" });
		const group = () => bar.createDiv({ cls: "nis-ed-group" });
		const button = (parent: HTMLElement, icon: string, label: string, fn: () => void) => {
			const b = parent.createEl("button", { cls: "nis-ed-btn clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.addEventListener("click", (e) => {
				e.preventDefault();
				fn();
			});
			return b;
		};

		const tools = group();
		const toolDefs: Array<[Tool, string, string]> = [
			["select", "mouse-pointer-2", t("toolSelect")],
			["crop", "crop", t("toolCrop")],
			["arrow", "move-up-right", t("toolArrow")],
			["rect", "square", t("toolRect")],
			["text", "type", t("toolText")],
			["mosaic", "grid-3x3", t("toolMosaic")],
		];
		for (const [tool, icon, label] of toolDefs) {
			this.toolBtns.set(tool, button(tools, icon, label, () => this.setTool(tool)));
		}

		const colors = group();
		for (const c of COLORS) {
			const b = colors.createEl("button", { cls: "nis-ed-swatch", attr: { "aria-label": `${t("color")} ${c}` } });
			b.setCssProps({ "--nis-swatch": c });
			b.addEventListener("click", () => {
				this.color = c;
				this.applyToSelection({ color: c });
				this.refreshButtons();
			});
			this.colorBtns.push(b);
		}

		const sizes = group();
		const sizeLabels = [t("sizeThin"), t("sizeMedium"), t("sizeThick")];
		SIZE_LEVELS.forEach((_, i) => {
			const b = sizes.createEl("button", { cls: "nis-ed-size", attr: { "aria-label": sizeLabels[i] } });
			b.createSpan({ cls: `nis-ed-dot nis-ed-dot-${i}` });
			b.addEventListener("click", () => {
				this.sizeLevel = i;
				this.applyToSelection({ size: true });
				this.refreshButtons();
			});
			this.sizeBtns.push(b);
		});

		const transform = group();
		button(transform, "rotate-ccw", t("rotateLeft"), () => this.rotate(-1));
		button(transform, "rotate-cw", t("rotateRight"), () => this.rotate(1));
		button(transform, "flip-horizontal-2", t("flip"), () => this.flip());

		const hist = group();
		this.undoBtn = button(hist, "undo-2", t("undo"), () => this.undo());
		this.redoBtn = button(hist, "redo-2", t("redo"), () => this.redo());

		bar.createDiv({ cls: "nis-ed-spacer" });
		const actions = bar.createDiv({ cls: "nis-ed-actions" });
		const cancel = actions.createEl("button", { text: t("cancel") });
		cancel.addEventListener("click", () => this.requestClose());
		this.saveBtn = actions.createEl("button", { cls: "mod-cta", text: t("editSave") });
		this.saveBtn.addEventListener("click", () => void this.save());

		this.stage = contentEl.createDiv({ cls: "nis-ed-stage" });
		this.canvas = this.stage.createEl("canvas", { cls: "nis-ed-canvas" });
		this.textInput = this.stage.createEl("input", {
			cls: "nis-ed-text nis-hidden",
			attr: { type: "text", placeholder: t("textPlaceholder") },
		});
		this.cropBar = this.stage.createDiv({ cls: "nis-ed-cropbar nis-hidden" });
		const applyCrop = this.cropBar.createEl("button", { cls: "mod-cta", text: t("applyCrop") });
		applyCrop.addEventListener("click", () => this.applyCrop());
		const cancelCrop = this.cropBar.createEl("button", { text: t("cancel") });
		cancelCrop.addEventListener("click", () => this.cancelCrop());

		this.statusEl = contentEl.createDiv({ cls: "nis-ed-status" });

		this.canvas.addEventListener("pointerdown", (e) => this.onDown(e));
		this.canvas.addEventListener("pointermove", (e) => this.onMove(e));
		this.canvas.addEventListener("pointerup", (e) => this.onUp(e));
		this.canvas.addEventListener("dblclick", (e) => this.onDoubleClick(e));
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
			if (this.cropRect) this.applyCrop();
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
		if (this.cropRect) return this.cancelCrop();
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
		if (tool !== "crop") this.cancelCrop();
		this.tool = tool;
		if (tool !== "select") this.selected = -1;
		this.canvas.toggleClass("is-select", tool === "select");
		this.setStatus(tool === "crop" ? t("cropHint") : "");
		this.refreshButtons();
		this.render();
	}

	private refreshButtons(): void {
		for (const [tool, b] of this.toolBtns) b.toggleClass("is-active", tool === this.tool);
		this.colorBtns.forEach((b, i) => b.toggleClass("is-active", COLORS[i] === this.color));
		this.sizeBtns.forEach((b, i) => b.toggleClass("is-active", i === this.sizeLevel));
		this.undoBtn?.toggleClass("is-disabled", this.index <= 0);
		this.redoBtn?.toggleClass("is-disabled", this.index >= this.history.length - 1);
	}

	// ── layout & drawing ───────────────────────────────────────────────

	private fit(): void {
		if (!this.stage) return;
		const b = this.state.base;
		const sw = this.stage.clientWidth - 24;
		const sh = this.stage.clientHeight - 24;
		this.scale = Math.max(0.02, Math.min(1, sw / b.width, sh / b.height));
		const win = this.canvas.ownerDocument.defaultView ?? window;
		const dpr = win.devicePixelRatio || 1;
		this.canvas.width = Math.max(1, Math.round(b.width * this.scale * dpr));
		this.canvas.height = Math.max(1, Math.round(b.height * this.scale * dpr));
		this.canvas.setCssStyles({ width: `${b.width * this.scale}px`, height: `${b.height * this.scale}px` });
		this.render();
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

		const lw = 1.5 / this.scale;
		if (this.selected >= 0 && this.state.objs[this.selected]) {
			const r = this.bounds(ctx, this.state.objs[this.selected]);
			ctx.save();
			ctx.setLineDash([6 / this.scale, 4 / this.scale]);
			ctx.lineWidth = lw;
			ctx.strokeStyle = "#1c7ed6";
			ctx.strokeRect(r.x - 4 / this.scale, r.y - 4 / this.scale, r.w + 8 / this.scale, r.h + 8 / this.scale);
			ctx.restore();
		}
		if (this.cropRect) {
			const c = normRect(this.cropRect);
			const { width: W, height: H } = this.state.base;
			ctx.save();
			ctx.fillStyle = "rgba(0,0,0,0.5)";
			ctx.beginPath();
			ctx.rect(0, 0, W, H);
			ctx.rect(c.x, c.y, c.w, c.h);
			ctx.fill("evenodd");
			ctx.setLineDash([6 / this.scale, 4 / this.scale]);
			ctx.lineWidth = lw;
			ctx.strokeStyle = "#fff";
			ctx.strokeRect(c.x, c.y, c.w, c.h);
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

	private toImage(e: { clientX: number; clientY: number }): { x: number; y: number } {
		const r = this.canvas.getBoundingClientRect();
		const b = this.state.base;
		return {
			x: Math.max(0, Math.min(b.width, ((e.clientX - r.left) / r.width) * b.width)),
			y: Math.max(0, Math.min(b.height, ((e.clientY - r.top) / r.height) * b.height)),
		};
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
		if (this.textAt) this.commitText();
		const p = this.toImage(e);
		this.canvas.setPointerCapture(e.pointerId);
		const u = this.unit();
		switch (this.tool) {
			case "select": {
				this.selected = this.hit(p.x, p.y);
				if (this.selected >= 0) this.drag = { mode: "move", x: p.x, y: p.y, orig: this.state.objs[this.selected] };
				this.render();
				return;
			}
			case "crop":
				this.cropRect = { x: p.x, y: p.y, w: 0, h: 0 };
				this.cropBar.addClass("nis-hidden");
				this.drag = { mode: "crop", x: p.x, y: p.y };
				return;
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
				this.canvas.releasePointerCapture(e.pointerId);
				this.startText(p.x, p.y, -1);
				return;
		}
		this.drag = { mode: "draw", x: p.x, y: p.y };
	}

	private onMove(e: PointerEvent): void {
		if (!this.drag) return;
		const p = this.toImage(e);
		if (this.drag.mode === "crop" && this.cropRect) {
			this.cropRect = { x: this.drag.x, y: this.drag.y, w: p.x - this.drag.x, h: p.y - this.drag.y };
		} else if (this.drag.mode === "draw" && this.draft) {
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
		const drag = this.drag;
		this.drag = null;
		if (!drag) return;
		const p = this.toImage(e);
		if (drag.mode === "crop") {
			const c = this.cropRect ? normRect(this.cropRect) : null;
			if (!c || c.w < 4 || c.h < 4) {
				this.cropRect = null;
				this.render();
				return;
			}
			this.cropRect = c;
			this.cropBar.removeClass("nis-hidden");
			this.render();
			return;
		}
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
		const cr = this.canvas.getBoundingClientRect();
		const sr = this.stage.getBoundingClientRect();
		this.textInput.value = existing?.kind === "text" ? existing.text : "";
		this.textInput.setCssStyles({
			left: `${cr.left - sr.left + x * this.scale}px`,
			top: `${cr.top - sr.top + y * this.scale}px`,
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

	private applyCrop(): void {
		const r = this.cropRect ? normRect(this.cropRect) : null;
		if (!r) return;
		const flat = this.flatten();
		const x = Math.round(r.x);
		const y = Math.round(r.y);
		const w = Math.max(1, Math.round(r.w));
		const h = Math.max(1, Math.round(r.h));
		const c = newCanvas(flat.ownerDocument, w, h);
		ctx2d(c).drawImage(flat, x, y, w, h, 0, 0, w, h);
		this.cropRect = null;
		this.cropBar.addClass("nis-hidden");
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.fit();
		this.setStatus("");
	}

	private cancelCrop(): void {
		if (!this.cropRect) return;
		this.cropRect = null;
		this.cropBar?.addClass("nis-hidden");
		this.render();
	}

	private rotate(dir: 1 | -1): void {
		this.cancelCrop();
		const flat = this.flatten();
		const c = newCanvas(flat.ownerDocument, flat.height, flat.width);
		const ctx = ctx2d(c);
		ctx.translate(c.width / 2, c.height / 2);
		ctx.rotate((dir * Math.PI) / 2);
		ctx.drawImage(flat, -flat.width / 2, -flat.height / 2);
		this.selected = -1;
		this.push({ base: c, objs: [] });
		this.fit();
	}

	private flip(): void {
		this.cancelCrop();
		const flat = this.flatten();
		const c = newCanvas(flat.ownerDocument, flat.width, flat.height);
		const ctx = ctx2d(c);
		ctx.translate(c.width, 0);
		ctx.scale(-1, 1);
		ctx.drawImage(flat, 0, 0);
		this.selected = -1;
		this.push({ base: c, objs: [] });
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
