import type { App } from "obsidian";
import { COLORS, EditorControls, type MosaicMode, SIZE_LEVELS, type Tool, isTool } from "./canvas/controls";
import {
	type CropHandle,
	type Pt,
	type Rect,
	type Size,
	type Turn,
	type View,
	boxOfRatio,
	cropFrame,
	dragBox,
	fitView,
	isWhole,
	keepInView,
	normRect,
	sameFrame,
	snapAngle,
	turnFrame,
	wholeFrame,
	zoomView,
} from "./canvas/geometry";
import { History } from "./canvas/history";
import { type MeasureText, type Obj, boundsOf, cropped, handlesOf, isHit, isMosaic, moved, resized, turned } from "./canvas/objects";
import { ANNOTATION_FONT, LINE_HEIGHT, Painter, type Scene, ctx2d, inkOn, measureWith, newCanvas, paintAnnotations, release, textFont } from "./canvas/paint";
import { StudioModal } from "./dialogs";
import { type EditedImage, type ExportOptions, type LoadedPicture, copyCanvas, encodeCanvas } from "./edit-image";
import { t, tf } from "./i18n";

/*
 * The image editor: crop, rotate, flip, and annotations (arrow, box, ellipse, pen, highlighter, text,
 * numbered steps, mosaic).
 *
 * What is being edited is a `Scene`: how the source picture is shown (turned, mirrored, cropped: a few
 * numbers) plus a list of annotations in pixels of the picture as shown. The source is never changed
 * and never copied, so every step can be undone at no cost, and annotations stay editable after a
 * crop or a rotation.
 *
 *   canvas/geometry   turning, cropping, zooming, the crop box: pure functions
 *   canvas/objects    annotations: bounds, moving, resizing, hit test: pure functions
 *   canvas/history    undo / redo
 *   canvas/paint      drawing, on screen and for export; owns all picture memory
 *   canvas/controls   toolbar and footer
 *   this file         pointer, keyboard, text box, saving
 *
 * Two layers: the picture with its mosaics is painted to a canvas of the stage's size and kept until
 * the view or the picture changes; annotations are drawn over a copy of it. So the cost of drawing a
 * line doesn't depend on the size of the picture.
 */

/** Saving is done by the caller. It throws to report a failure; `signal` tells when the user gave up. */
export type SaveHandler = (image: EditedImage, status: (text: string) => void, signal: AbortSignal) => Promise<void>;

/** A failure to save for which there is another way to go. */
export class SaveProblem extends Error {
	constructor(
		message: string,
		readonly instead?: { label: string; save: SaveHandler },
	) {
		super(message);
	}
}

/** What the editor remembers between uses (stored in the plugin settings). */
export interface EditorPrefs {
	tool: string;
	color: string;
	size: number;
	textBg: boolean;
	/** mosaic tool: drag a rectangle, or paint with a brush */
	mosaicMode?: MosaicMode;
}

export interface EditorOptions {
	/** The editor takes the picture over and frees its memory when it closes. */
	picture: LoadedPicture;
	output: ExportOptions;
	prefs: EditorPrefs | null;
	onPrefs: (prefs: EditorPrefs) => void;
	save: SaveHandler;
	onClosed?: () => void;
}

const CROP_HANDLES: CropHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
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
/** Room kept around the picture when it is fitted to the window (for the crop handles). */
const FIT_MARGIN = 24;

type Drag =
	| { mode: "draw"; x: number; y: number }
	| { mode: "move"; x: number; y: number; orig: Obj }
	| { mode: "handle"; x: number; y: number; orig: Obj; handle: string }
	| { mode: "pan"; sx: number; sy: number; vx: number; vy: number };

export class ImageEditorModal extends StudioModal {
	private painter!: Painter;
	private history!: History<Scene>;
	private original!: Scene;
	private controls!: EditorControls;
	private win!: Window & typeof globalThis;
	private measure!: MeasureText;

	private stage!: HTMLDivElement;
	private canvas!: HTMLCanvasElement;
	private textInput!: HTMLTextAreaElement;
	private cropBox!: HTMLDivElement;

	private tool: Tool = "arrow";
	private prevTool: Tool = "arrow";
	private color = COLORS[0];
	private sizeLevel = 1;
	private textBg = false;
	private mosaicMode: MosaicMode = "rect";
	private accent = "#7c5cff";

	private view: View = { scale: 1, x: 0, y: 0 };
	/** Follow the window size until the user zooms or pans. */
	private fitted = true;
	private dpr = 1;

	private selected = -1;
	private draft: Obj | null = null;
	/** An annotation being moved or resized: shown in place of the stored one until released. */
	private live: { index: number; obj: Obj } | null = null;
	private drag: Drag | null = null;
	/** Pointer position over the picture, for the brush-size preview. */
	private hover: Pt | null = null;
	private textAt: { x: number; y: number; editIndex: number } | null = null;

	private cropRect: Rect | null = null;
	private cropRatio: number | null = null;
	private cropRatioKey = "free";
	private cropDrag: { handle: CropHandle; start: Pt; orig: Rect; moved: boolean } | null = null;

	private spaceDown = false;
	private escArmed = false;
	/** Set while saving. */
	private saving: AbortController | null = null;
	/** The last encoded result, so that trying again doesn't encode it again. */
	private encoded: { scene: Scene; image: EditedImage } | null = null;
	private cleanup: Array<() => void> = [];

	constructor(
		app: App,
		private opts: EditorOptions,
	) {
		super(app);
	}

	// ── state ──────────────────────────────────────────────────────────

	private get scene(): Scene {
		return this.history.current;
	}

	/** Size of the picture as shown now. */
	private get size(): Size {
		return this.scene.frame.crop;
	}

	private push(scene: Scene): void {
		if (this.saving) return; // what is being saved is settled
		this.history.push(scene);
		this.escArmed = false;
		this.refresh();
		this.render();
	}

	private setObjs(objs: readonly Obj[]): void {
		this.push({ frame: this.scene.frame, objs });
	}

	private replaceObj(index: number, obj: Obj): readonly Obj[] {
		return this.scene.objs.map((o, i) => (i === index ? obj : o));
	}

	private step(back: boolean): void {
		if (this.textAt) this.commitText();
		const before = this.size;
		if (!(back ? this.history.undo() : this.history.redo())) return;
		this.selected = -1;
		this.escArmed = false;
		this.resetCropBox();
		this.refresh();
		if (before.w !== this.size.w || before.h !== this.size.h) this.fit();
		this.render();
		this.placeOverlays();
	}

	get dirty(): boolean {
		const { scene, original } = this;
		return scene !== original && (scene.objs.length > 0 || !sameFrame(scene.frame, original.frame));
	}

	/** Stroke width, text size, mosaic cell… relative to the picture, so they look the same on any size. */
	private sized(px: number, min: number): number {
		const unit = Math.max(1, Math.max(this.size.w, this.size.h) / 400) * SIZE_LEVELS[this.sizeLevel];
		return Math.max(min, Math.round(px * unit));
	}
	private strokeWidth = () => this.sized(3, 1);
	private highlightWidth = () => this.sized(12, 4);
	private textSize = () => this.sized(16, 8);
	private stepSize = () => this.sized(11, 6);
	private mosaicCell = () => this.sized(8, 8);
	private mosaicBrush = () => this.sized(16, 8);

	private nextStep(): number {
		return this.scene.objs.reduce((n, o) => (o.kind === "step" ? Math.max(n, o.n) : n), 0) + 1;
	}

	private selectedObj(): Obj | undefined {
		return this.scene.objs[this.selected];
	}

	// ── opening and closing ────────────────────────────────────────────

	onOpen(): void {
		const { contentEl, modalEl } = this;
		const { picture, prefs } = this.opts;
		const doc = contentEl.ownerDocument;
		this.win = (doc.defaultView ?? window);
		modalEl.addClass("nis-editor-modal");
		this.titleEl.setText(t("editorTitle"));

		this.painter = new Painter(picture.source, doc);
		this.original = { frame: wholeFrame(this.painter.size), objs: [] };
		this.history = new History(this.original);

		this.accent = this.win.getComputedStyle(modalEl).getPropertyValue("--interactive-accent").trim() || this.accent;
		if (prefs) {
			if (COLORS.includes(prefs.color)) this.color = prefs.color;
			if (prefs.size >= 0 && prefs.size < SIZE_LEVELS.length) this.sizeLevel = prefs.size;
			this.textBg = !!prefs.textBg;
			if (prefs.mosaicMode === "brush") this.mosaicMode = "brush";
		}

		const bar = contentEl.createDiv({ cls: "nis-ed-toolbar" });
		// clicking the toolbar must not take the focus out of the text being typed
		bar.addEventListener("mousedown", (e) => {
			if (this.textAt && (e.target as HTMLElement).closest("button")) e.preventDefault();
		});
		this.stage = contentEl.createDiv({ cls: "nis-ed-stage" });
		this.canvas = this.stage.createEl("canvas", { cls: "nis-ed-canvas" });
		this.measure = measureWith(ctx2d(newCanvas(doc, 1, 1)));
		this.textInput = this.stage.createEl("textarea", {
			cls: "nis-ed-text nis-hidden",
			attr: { rows: "1", placeholder: t("textPlaceholder"), spellcheck: "false" },
		});
		this.cropBox = this.stage.createDiv({ cls: "nis-ed-crop nis-hidden" });
		const grid = this.cropBox.createDiv({ cls: "nis-ed-crop-grid" });
		for (const line of ["v1", "v2", "h1", "h2"]) grid.createDiv({ cls: `nis-ed-crop-line nis-ed-crop-${line}` });
		for (const h of CROP_HANDLES) this.cropBox.createDiv({ cls: "nis-ed-crop-h", attr: { "data-handle": h } });

		this.controls = new EditorControls(bar, contentEl.createDiv({ cls: "nis-ed-footer" }), {
			tool: (tool) => this.setTool(tool),
			color: (color) => {
				this.color = color;
				this.restyle((o) => ("color" in o ? { ...o, color } : o));
			},
			size: (level) => {
				this.sizeLevel = level;
				this.restyle((o) => this.withSize(o));
			},
			mosaic: (mode) => this.setMosaicMode(mode),
			textBackground: () => {
				this.textBg = !this.textBg;
				this.restyle((o) => (o.kind === "text" ? { ...o, bg: this.textBg } : o));
			},
			ratio: (key) => this.setCropRatio(key),
			cancelCrop: () => this.cancelCrop(),
			applyCrop: () => this.applyCrop(),
			rotate: (clockwise) => this.turn(clockwise ? "cw" : "ccw"),
			flip: () => this.turn("flip"),
			undo: () => this.step(true),
			redo: () => this.step(false),
			zoom: (factor) => this.zoomBy(factor),
			zoomActual: () => this.zoomTo(1),
			zoomFit: () => this.showAll(),
			copy: () => void this.copyResult(),
			cancel: () => this.requestClose(),
			save: () => void this.save(),
		});

		this.listen(doc);
		this.registerKeys();
		this.guardClose();
		const sizes = new this.win.ResizeObserver(() => this.layout());
		sizes.observe(this.stage);
		this.cleanup.push(() => sizes.disconnect());

		this.setTool(prefs && isTool(prefs.tool) && prefs.tool !== "crop" ? prefs.tool : "arrow");
		if (picture.reduced) this.say(tf("tooLarge", { w: picture.source.width, h: picture.source.height }));
		this.layout();
	}

	onClose(): void {
		this.saving?.abort();
		this.opts.onPrefs({
			tool: this.tool === "crop" ? this.prevTool : this.tool,
			color: this.color,
			size: this.sizeLevel,
			textBg: this.textBg,
			mosaicMode: this.mosaicMode,
		});
		this.cleanup.forEach((f) => f());
		this.cleanup = [];
		this.win.cancelAnimationFrame(this.frame);
		this.painter.dispose();
		release(this.ground);
		release(this.canvas);
		this.ground = null;
		this.encoded = null;
		this.contentEl.empty();
		this.opts.onClosed?.();
	}

	private listen(doc: Document): void {
		const { stage, textInput } = this;
		stage.addEventListener("pointerdown", (e) => this.onDown(e));
		stage.addEventListener("pointermove", (e) => this.onMove(e));
		stage.addEventListener("pointerup", (e) => this.onUp(e));
		stage.addEventListener("pointercancel", (e) => this.onUp(e));
		stage.addEventListener("pointerleave", () => {
			if (!this.hover) return;
			this.hover = null;
			this.render();
		});
		stage.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
		// middle button: pan (and no auto-scroll)
		stage.addEventListener("auxclick", (e) => e.preventDefault());
		// with the pointer captured by the stage, clicks are reported on the stage
		stage.addEventListener("dblclick", (e) => this.onDoubleClick(e));
		// the graphics driver was reset: everything that was on a canvas is gone
		this.canvas.addEventListener("contextrestored", () => {
			this.painter.forget();
			this.groundOf = null;
			this.render();
		});

		textInput.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
				e.preventDefault();
				this.commitText();
			} else if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				this.cancelText();
			}
		});
		textInput.addEventListener("input", () => this.placeText());
		textInput.addEventListener("blur", () => this.commitText());

		// hold Space to pan
		const space = (down: boolean) => (e: KeyboardEvent) => {
			if (e.code !== "Space") return;
			const tag = (e.target as HTMLElement)?.tagName;
			if (down && (this.textAt || e.repeat || tag === "INPUT" || tag === "TEXTAREA")) return;
			if (down) e.preventDefault();
			this.spaceDown = down;
			this.updateCursor();
		};
		const onDown = space(true);
		const onUp = space(false);
		const onBlur = () => (this.spaceDown = false);
		doc.addEventListener("keydown", onDown, true);
		doc.addEventListener("keyup", onUp, true);
		this.win.addEventListener("blur", onBlur);
		this.cleanup.push(() => {
			doc.removeEventListener("keydown", onDown, true);
			doc.removeEventListener("keyup", onUp, true);
			this.win.removeEventListener("blur", onBlur);
		});
	}

	private registerKeys(): void {
		const key = (mods: Array<"Mod" | "Shift">, k: string, fn: () => void) =>
			this.scope.register(mods, k, (e) => {
				if (this.textAt) return true; // typing in the text box
				e.preventDefault();
				fn();
				return false;
			});
		key(["Mod"], "z", () => this.step(true));
		key(["Mod", "Shift"], "z", () => this.step(false));
		key(["Mod"], "y", () => this.step(false));
		key(["Mod"], "c", () => void this.copyResult());
		// also while typing a text: save() finishes it first
		this.scope.register(["Mod"], "s", (e) => {
			e.preventDefault();
			void this.save();
			return false;
		});
		for (const [k, dx, dy] of [["ArrowLeft", -1, 0], ["ArrowRight", 1, 0], ["ArrowUp", 0, -1], ["ArrowDown", 0, 1]] as const) {
			key([], k, () => this.nudge(dx, dy));
			key(["Shift"], k, () => this.nudge(10 * dx, 10 * dy));
		}
		key([], "Delete", () => this.deleteSelected());
		key([], "Backspace", () => this.deleteSelected());
		key([], "Enter", () => {
			if (this.tool === "crop") this.applyCrop();
		});
		const tools: Record<string, Tool> = { v: "select", c: "crop", a: "arrow", r: "rect", o: "ellipse", p: "pen", h: "highlighter", t: "text", n: "step" };
		for (const [k, tool] of Object.entries(tools)) key([], k, () => this.setTool(tool));
		// M: mosaic tool; pressed again, switch between rectangle and brush
		key([], "m", () => {
			if (this.tool === "mosaic") this.setMosaicMode(this.mosaicMode === "rect" ? "brush" : "rect");
			else this.setTool("mosaic");
		});
		key([], "=", () => this.zoomBy(1.25));
		key(["Shift"], "=", () => this.zoomBy(1.25));
		key(["Shift"], "+", () => this.zoomBy(1.25));
		key([], "+", () => this.zoomBy(1.25));
		key([], "-", () => this.zoomBy(1 / 1.25));
		key([], "0", () => this.showAll());
		key([], "1", () => this.zoomTo(1));
	}

	/**
	 * Obsidian calls this when Escape is pressed (its default closes the modal).
	 * Cancel the current step first, and never drop unsaved edits with a single key press.
	 */
	onEscapeKey(): void {
		if (this.textAt) return this.cancelText();
		if (this.tool === "crop" && !this.saving) return this.cancelCrop();
		if (this.selected >= 0 && !this.saving) {
			this.selected = -1;
			this.refresh();
			this.render();
			return;
		}
		this.requestClose();
	}

	/** Close, but ask first when there is something to lose (or to stop: a save that is under way). */
	private requestClose(): void {
		if ((this.dirty || this.saving) && !this.escArmed) {
			this.say(t("discardHint"));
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
				if (!el.classList?.contains("modal-bg") && !el.closest?.(".modal-close-button")) return;
				if (!(this.dirty || this.saving) || this.escArmed) return;
				e.stopPropagation();
				e.preventDefault();
				this.requestClose();
			},
			true,
		);
	}

	// ── tools ──────────────────────────────────────────────────────────

	private say(text: string, isError = false): void {
		this.escArmed = false; // the "press Esc again" hint is no longer shown
		this.controls.showStatus(text, isError);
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
		}
	}

	private setTool(tool: Tool): void {
		if (this.textAt) this.commitText();
		if (tool === "crop" && this.tool === "crop") return;
		if (tool === "crop") this.prevTool = this.tool;
		this.tool = tool;
		this.cropDrag = null;
		this.cropRatio = null;
		this.cropRatioKey = "free";
		// the box starts as the whole picture, ready to be dragged in from any side
		this.cropRect = tool === "crop" ? this.whole() : null;
		this.placeCrop();
		if (tool !== "select") this.selected = -1;
		this.say(this.toolHint());
		this.refresh();
		this.updateCursor();
		this.render();
	}

	private setMosaicMode(mode: MosaicMode): void {
		this.mosaicMode = mode;
		if (this.tool !== "mosaic") this.setTool("mosaic");
		this.say(this.toolHint());
		this.refresh();
		this.render();
	}

	private refresh(): void {
		const sel = this.selectedObj();
		this.controls.refresh({
			tool: this.tool,
			color: this.color,
			size: this.sizeLevel,
			mosaic: this.mosaicMode,
			textBackground: sel?.kind === "text" ? sel.bg : this.textBg,
			hasText: this.tool === "text" || sel?.kind === "text",
			noColor: this.tool === "mosaic" || (!!sel && isMosaic(sel)),
			canUndo: this.history.canUndo,
			canRedo: this.history.canRedo,
		});
	}

	private withSize(o: Obj): Obj {
		switch (o.kind) {
			case "arrow":
			case "rect":
			case "ellipse":
				return { ...o, width: this.strokeWidth() };
			case "pen":
				return { ...o, width: o.highlight ? this.highlightWidth() : this.strokeWidth() };
			case "text":
				return { ...o, size: this.textSize() };
			case "step":
				return { ...o, size: this.stepSize() };
			case "mosaic":
				return { ...o, cell: this.mosaicCell() };
			case "mosaicPen":
				return { ...o, width: this.mosaicBrush(), cell: this.mosaicCell() };
		}
	}

	/** A color, size or background was picked: use it for the selected annotation and the text being typed, too. */
	private restyle(change: (o: Obj) => Obj): void {
		const o = this.selectedObj();
		if (o && this.tool !== "crop") {
			const next = change(o);
			if (next !== o) this.setObjs(this.replaceObj(this.selected, next));
		}
		this.placeText();
		this.refresh();
	}

	// ── view ───────────────────────────────────────────────────────────

	private get stageSize(): Size {
		return { w: this.stage.clientWidth, h: this.stage.clientHeight };
	}

	/** Size the canvas to the stage, then keep the picture fitted (or in place). */
	private layout(): void {
		const { w, h } = this.stageSize;
		this.dpr = this.win.devicePixelRatio || 1;
		this.canvas.width = Math.max(1, Math.round(w * this.dpr));
		this.canvas.height = Math.max(1, Math.round(h * this.dpr));
		this.canvas.setCssStyles({ width: `${w}px`, height: `${h}px` });
		if (this.fitted) this.fit();
		else this.setView(this.view);
		this.draw(); // now: resizing has just cleared the canvas
		this.placeOverlays();
	}

	private fit(): void {
		this.view = fitView(this.stageSize, this.size, FIT_MARGIN);
		this.fitted = true;
		this.controls.showZoom(this.view.scale, this.size.w, this.size.h);
	}

	private showAll(): void {
		this.fit();
		this.render();
		this.placeOverlays();
	}

	private setView(view: View): void {
		this.view = keepInView(view, this.stageSize, this.size);
		this.fitted = false;
		this.controls.showZoom(this.view.scale, this.size.w, this.size.h);
		this.render();
		this.placeOverlays();
	}

	private zoomTo(scale: number, at: Pt = { x: this.stage.clientWidth / 2, y: this.stage.clientHeight / 2 }): void {
		this.setView(zoomView(this.view, scale, at));
	}

	private zoomBy(factor: number, at?: Pt): void {
		this.zoomTo(this.view.scale * factor, at);
	}

	private onWheel(e: WheelEvent): void {
		e.preventDefault();
		const r = this.stage.getBoundingClientRect();
		if (e.ctrlKey || e.metaKey) {
			// mouse wheel with Ctrl/⌘, or a trackpad pinch
			this.zoomBy(Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025)), { x: e.clientX - r.left, y: e.clientY - r.top });
			return;
		}
		const k = e.deltaMode === 1 ? 16 : 1;
		const sideways = e.shiftKey && !e.deltaX;
		const dx = (sideways ? e.deltaY : e.deltaX) * k;
		const dy = sideways ? 0 : e.deltaY * k;
		this.setView({ ...this.view, x: this.view.x - dx, y: this.view.y - dy });
	}

	/** Keep the HTML parts over the canvas (crop box, text box) in place after a zoom or pan. */
	private placeOverlays(): void {
		this.placeCrop();
		this.placeText();
	}

	// ── drawing ────────────────────────────────────────────────────────

	private frame = 0;
	private ground: HTMLCanvasElement | null = null;
	/** What the ground layer shows now. */
	private groundOf: readonly unknown[] | null = null;
	private checker: CanvasPattern | null = null;

	/** Draw at the next frame. Several changes before that (fast pointer moves) are drawn once. */
	private render(): void {
		if (this.frame) return;
		this.frame = this.win.requestAnimationFrame(() => {
			this.frame = 0;
			this.draw();
		});
	}

	/** The annotations as shown now: with a move / resize in progress and without the text being typed. */
	private shown(): Obj[] {
		const editing = this.textAt?.editIndex ?? -1;
		const objs = this.scene.objs.map((o, i) => (this.live?.index === i ? this.live.obj : o)).filter((_, i) => i !== editing);
		if (this.draft) objs.push(this.draft);
		return objs;
	}

	private draw(): void {
		const { scale: s, x, y } = this.view;
		const d = this.dpr;
		const place = { k: d * s, x: d * x, y: d * y };
		const objs = this.shown();
		// a mosaic that is being painted or moved changes with every frame, the others don't
		const active = this.draft ?? this.live?.obj;
		const changing = active && isMosaic(active) ? active : null;
		const still = objs.filter((o) => isMosaic(o) && o !== changing);
		this.drawGround(place, still);

		const ctx = ctx2d(this.canvas);
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
		if (this.ground) ctx.drawImage(this.ground, 0, 0);
		if (changing) {
			this.painter.mosaics(ctx, this.scene.frame, [changing], place);
			this.paintBackdrop(ctx, place);
		}
		ctx.setTransform(place.k, 0, 0, place.k, place.x, place.y);
		// what sticks out of the picture is not part of the result, so don't show it either
		ctx.save();
		ctx.beginPath();
		ctx.rect(0, 0, this.size.w, this.size.h);
		ctx.clip();
		paintAnnotations(ctx, objs, place.k);
		ctx.restore();

		const sel = this.live?.index === this.selected ? this.live.obj : this.selectedObj();
		if (sel && this.textAt?.editIndex !== this.selected) this.paintSelection(ctx, sel);
		if (this.hover && this.tool === "mosaic" && this.mosaicMode === "brush" && !this.spaceDown) this.paintBrush(ctx, this.hover);
	}

	/** The picture with its settled mosaics, on a checkerboard that shows through transparent parts. */
	private drawGround(place: { k: number; x: number; y: number }, mosaics: Obj[]): void {
		const { width, height } = this.canvas;
		const now = [width, height, place.k, place.x, place.y, this.scene.frame, ...mosaics];
		if (this.groundOf?.length === now.length && now.every((v, i) => v === this.groundOf![i])) return;
		this.groundOf = now;
		this.ground ??= newCanvas(this.canvas.ownerDocument, width, height);
		if (this.ground.width !== width) this.ground.width = width;
		if (this.ground.height !== height) this.ground.height = height;
		const ctx = ctx2d(this.ground);
		const { w, h } = this.size;
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.clearRect(0, 0, width, height);
		this.painter.ground(ctx, { frame: this.scene.frame, objs: mosaics }, place);
		this.paintBackdrop(ctx, place);
		ctx.save();
		ctx.globalCompositeOperation = "destination-over";
		ctx.shadowColor = "rgba(0, 0, 0, 0.28)";
		ctx.shadowBlur = 24 * this.dpr;
		ctx.shadowOffsetY = 6 * this.dpr;
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(place.x, place.y, w * place.k, h * place.k);
		ctx.restore();
	}

	/** The checkerboard behind a see-through picture. */
	private paintBackdrop(ctx: CanvasRenderingContext2D, place: { k: number; x: number; y: number }): void {
		this.checker ??= this.checkerboard(ctx);
		if (!this.checker) return;
		ctx.save();
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.globalCompositeOperation = "destination-over";
		ctx.fillStyle = this.checker;
		ctx.fillRect(place.x, place.y, this.size.w * place.k, this.size.h * place.k);
		ctx.restore();
	}

	private checkerboard(ctx: CanvasRenderingContext2D): CanvasPattern | null {
		const n = Math.round(8 * this.dpr);
		const c = newCanvas(this.canvas.ownerDocument, 2 * n, 2 * n);
		const cctx = ctx2d(c);
		cctx.fillStyle = "#ffffff";
		cctx.fillRect(0, 0, 2 * n, 2 * n);
		cctx.fillStyle = "#e3e3e3";
		cctx.fillRect(0, 0, n, n);
		cctx.fillRect(n, n, n, n);
		return ctx.createPattern(c, "repeat");
	}

	/** Dashed outline and control points of the selected annotation (sizes in screen pixels). */
	private paintSelection(ctx: CanvasRenderingContext2D, o: Obj): void {
		const s = this.view.scale;
		ctx.save();
		ctx.lineWidth = 1.5 / s;
		ctx.strokeStyle = this.accent;
		if (o.kind !== "arrow") {
			const r = boundsOf(o, this.measure);
			const pad = 4 / s;
			ctx.setLineDash([5 / s, 3 / s]);
			ctx.strokeRect(r.x - pad, r.y - pad, r.w + 2 * pad, r.h + 2 * pad);
			ctx.setLineDash([]);
		}
		const k = 8 / s;
		ctx.fillStyle = "#ffffff";
		for (const h of handlesOf(o, 4 / s, this.measure)) {
			ctx.beginPath();
			if (o.kind === "arrow") ctx.arc(h.x, h.y, k * 0.6, 0, Math.PI * 2);
			else ctx.rect(h.x - k / 2, h.y - k / 2, k, k);
			ctx.fill();
			ctx.stroke();
		}
		ctx.restore();
	}

	/** Size of the mosaic brush, around the pointer. */
	private paintBrush(ctx: CanvasRenderingContext2D, at: Pt): void {
		const s = this.view.scale;
		ctx.beginPath();
		ctx.arc(at.x, at.y, (this.draft?.kind === "mosaicPen" ? this.draft.width : this.mosaicBrush()) / 2, 0, Math.PI * 2);
		ctx.lineWidth = 3 / s;
		ctx.strokeStyle = "rgba(0, 0, 0, 0.55)";
		ctx.stroke();
		ctx.lineWidth = 1.5 / s;
		ctx.strokeStyle = "#ffffff";
		ctx.stroke();
	}

	// ── pointer ────────────────────────────────────────────────────────

	/** A pointer position in pixels of the picture. `inside`: moved to the nearest point on it. */
	private toPicture(e: { clientX: number; clientY: number }, inside = true): Pt {
		const r = this.canvas.getBoundingClientRect();
		const x = (e.clientX - r.left - this.view.x) / this.view.scale;
		const y = (e.clientY - r.top - this.view.y) / this.view.scale;
		const { w, h } = this.size;
		return inside ? { x: Math.max(0, Math.min(w, x)), y: Math.max(0, Math.min(h, y)) } : { x, y };
	}

	/** The topmost annotation at a point, or -1. */
	private hit(p: Pt): number {
		const { objs } = this.scene;
		for (let i = objs.length - 1; i >= 0; i--) if (isHit(objs[i], p, 8 / this.view.scale, this.measure)) return i;
		return -1;
	}

	/** The selected annotation's control point under the pointer, if any. */
	private handleAt(p: Pt): string | null {
		const o = this.selectedObj();
		if (!o) return null;
		let best: string | null = null;
		let bestD = 9 / this.view.scale;
		for (const h of handlesOf(o, 4 / this.view.scale, this.measure)) {
			const d = Math.hypot(h.x - p.x, h.y - p.y);
			if (d <= bestD) {
				best = h.id;
				bestD = d;
			}
		}
		return best;
	}

	private updateCursor(p?: Pt): void {
		const idle = this.tool === "select" ? "default" : this.tool === "text" ? "text" : "crosshair";
		const { drag } = this;
		let cursor = idle;
		if (drag?.mode === "pan") cursor = "grabbing";
		else if (this.spaceDown) cursor = "grab";
		else if (drag?.mode === "move") cursor = "move";
		else if (drag?.mode === "handle") cursor = HANDLE_CURSORS[drag.handle];
		else if (p && this.tool !== "crop") {
			const h = this.handleAt(p);
			if (h) cursor = HANDLE_CURSORS[h];
			else if (this.tool === "select" && this.hit(p) >= 0) cursor = "move";
		}
		this.canvas.setCssStyles({ cursor });
	}

	/** Fingers on the picture, and the view when the second one touched it. */
	private fingers = new Map<number, Pt>();
	private pinch: { d: number; at: Pt; view: View } | null = null;

	/** Middle of the first two fingers (in the stage) and their distance. */
	private spread(): { d: number; at: Pt } {
		const [a, b] = Array.from(this.fingers.values());
		const r = this.stage.getBoundingClientRect();
		return { d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), at: { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top } };
	}

	/** A second finger: zoom and pan instead of what the first one had begun. */
	private startPinch(): void {
		if (this.cropDrag) this.cropRect = this.cropDrag.orig;
		if (this.textAt && !this.textInput.value) this.cancelText();
		this.cropDrag = this.draft = this.live = this.drag = null;
		this.pinch = { ...this.spread(), view: this.view };
		this.render();
		this.placeOverlays();
	}

	private movePinch({ d, at, view }: NonNullable<ImageEditorModal["pinch"]>): void {
		const now = this.spread();
		const next = zoomView(view, (view.scale * now.d) / d, at);
		this.setView({ ...next, x: next.x + now.at.x - at.x, y: next.y + now.at.y - at.y });
	}

	private onDown(e: PointerEvent): void {
		if (this.saving) return;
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
		const p = this.toPicture(e, false);
		this.stage.setPointerCapture(e.pointerId);

		// a control point of the selected annotation (works with any tool)
		const handle = this.handleAt(p);
		const sel = this.selectedObj();
		if (handle && sel) {
			this.drag = { mode: "handle", ...p, orig: sel, handle };
			this.updateCursor(p);
			return;
		}
		if (this.tool === "select") {
			this.selected = this.hit(p);
			const o = this.selectedObj();
			if (o) this.drag = { mode: "move", ...p, orig: o };
			this.refresh();
			this.updateCursor(p);
			this.render();
			return;
		}
		const c = this.toPicture(e);
		if (this.tool === "text") {
			e.preventDefault(); // keep the focus in the text box that opens now
			this.stage.releasePointerCapture(e.pointerId);
			this.startText(c.x, c.y, -1);
			return;
		}
		this.draft = this.newObj(this.tool, c);
		this.selected = -1;
		this.drag = { mode: "draw", ...c };
		this.render();
	}

	/** A new annotation at the point where the pointer went down. */
	private newObj(tool: Exclude<Tool, "select" | "crop" | "text">, { x, y }: Pt): Obj {
		const { color } = this;
		switch (tool) {
			case "arrow":
				return { kind: "arrow", x1: x, y1: y, x2: x, y2: y, color, width: this.strokeWidth() };
			case "rect":
			case "ellipse":
				return { kind: tool, x, y, w: 0, h: 0, color, width: this.strokeWidth() };
			case "pen":
				return { kind: "pen", pts: [x, y], color, width: this.strokeWidth(), highlight: false };
			case "highlighter":
				return { kind: "pen", pts: [x, y], color, width: this.highlightWidth(), highlight: true };
			case "step":
				return { kind: "step", x, y, n: this.nextStep(), color, size: this.stepSize() };
			case "mosaic":
				return this.mosaicMode === "brush"
					? { kind: "mosaicPen", pts: [x, y], width: this.mosaicBrush(), cell: this.mosaicCell() }
					: { kind: "mosaic", x, y, w: 0, h: 0, cell: this.mosaicCell() };
		}
	}

	private onMove(e: PointerEvent): void {
		if (this.fingers.has(e.pointerId)) this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (this.pinch) {
			if (this.fingers.size === 2) this.movePinch(this.pinch);
			return;
		}
		if (this.cropDrag) {
			this.dragCrop(e, this.cropDrag);
			return;
		}
		const d = this.drag;
		const brush = this.tool === "mosaic" && this.mosaicMode === "brush" && d?.mode !== "pan";
		this.hover = brush ? this.toPicture(e, false) : null;
		if (!d) {
			if (e.target === this.canvas) this.updateCursor(this.toPicture(e, false));
			if (brush) this.render();
			return;
		}
		if (d.mode === "pan") {
			this.setView({ ...this.view, x: d.vx + e.clientX - d.sx, y: d.vy + e.clientY - d.sy });
			return;
		}
		if (d.mode === "draw") {
			if (this.draft) this.draft = this.drawn(this.draft, d, e);
		} else {
			const p = this.toPicture(e, false);
			const obj = d.mode === "move" ? moved(d.orig, p.x - d.x, p.y - d.y) : resized(d.orig, d.handle, p.x - d.x, p.y - d.y, e.shiftKey, this.measure);
			this.live = { index: this.selected, obj };
		}
		this.render();
	}

	/** The annotation being drawn, with the pointer at its new place. */
	private drawn(o: Obj, start: Pt, e: PointerEvent): Obj {
		const p = this.toPicture(e);
		switch (o.kind) {
			case "arrow": {
				const q = e.shiftKey ? snapAngle(o.x1, o.y1, p.x, p.y) : p;
				return { ...o, x2: q.x, y2: q.y };
			}
			case "rect":
			case "ellipse":
			case "mosaic": {
				let w = p.x - start.x;
				let h = p.y - start.y;
				if (e.shiftKey && o.kind !== "mosaic") {
					const m = Math.max(Math.abs(w), Math.abs(h));
					w = Math.sign(w || 1) * m;
					h = Math.sign(h || 1) * m;
				}
				return { ...o, w, h };
			}
			case "pen":
			case "mosaicPen": {
				// Shift: a straight line from the starting point
				if (e.shiftKey) return { ...o, pts: [o.pts[0], o.pts[1], p.x, p.y] };
				// all positions since the last event (fast strokes stay round); the draft's list is its own
				const min = 1.5 / this.view.scale;
				const steps = e.getCoalescedEvents?.() ?? [];
				for (const step of steps.length ? steps : [e]) {
					const q = this.toPicture(step);
					const n = o.pts.length;
					if (Math.hypot(q.x - o.pts[n - 2], q.y - o.pts[n - 1]) >= min) o.pts.push(q.x, q.y);
				}
				return { ...o };
			}
			case "step":
				return { ...o, ...p };
			case "text":
				return o;
		}
	}

	private onUp(e: PointerEvent): void {
		this.fingers.delete(e.pointerId);
		if (this.pinch) {
			// the finger that stays down does nothing until it is lifted too
			if (!this.fingers.size) this.pinch = null;
			return;
		}
		if (this.cropDrag) {
			this.endCropDrag(this.cropDrag);
			return;
		}
		const { drag, draft, live } = this;
		this.drag = this.draft = this.live = null;
		if (!drag) return;
		if (drag.mode === "pan") {
			this.updateCursor();
			return;
		}
		if (drag.mode !== "draw") {
			const p = this.toPicture(e, false);
			const far = Math.hypot(p.x - drag.x, p.y - drag.y) * this.view.scale > 0.5;
			if (live && far) this.setObjs(this.replaceObj(live.index, live.obj));
			else this.render();
			this.updateCursor(p);
			return;
		}
		if (!draft || !this.isWorthKeeping(draft)) {
			this.render();
			return;
		}
		this.setObjs([...this.scene.objs, "w" in draft ? { ...draft, ...normRect(draft) } : draft]);
		// the new annotation stays selected, so it can be adjusted right away
		this.selected = this.scene.objs.length - 1;
		this.refresh();
		if (this.tool === "step") this.say(this.toolHint());
	}

	/** Not just a click without a drag (which only leaves something with a pen or a numbered step). */
	private isWorthKeeping(o: Obj): boolean {
		const s = this.view.scale;
		if (o.kind === "arrow") return Math.hypot(o.x2 - o.x1, o.y2 - o.y1) * s > 4;
		return "w" in o ? Math.abs(o.w) * s > 3 && Math.abs(o.h) * s > 3 : true;
	}

	private onDoubleClick(e: MouseEvent): void {
		if (this.tool === "crop" || (e.target !== this.canvas && e.target !== this.stage)) return;
		const i = this.hit(this.toPicture(e, false));
		const o = this.scene.objs[i];
		if (o?.kind === "text") this.startText(o.x, o.y, i);
	}

	// ── text ───────────────────────────────────────────────────────────

	private startText(x: number, y: number, editIndex: number): void {
		const existing = this.scene.objs[editIndex];
		this.textAt = { x, y, editIndex };
		this.textInput.value = existing?.kind === "text" ? existing.text : "";
		this.textInput.removeClass("nis-hidden");
		this.selected = editIndex;
		this.placeText();
		this.refresh();
		this.render();
		this.textInput.focus();
	}

	/** Place and size the text box like the text it will become (font, color, background, zoom). */
	private placeText(): void {
		const at = this.textAt;
		if (!at) return;
		const existing = this.scene.objs[at.editIndex];
		const { size, color, bg } = existing?.kind === "text" ? existing : { size: this.textSize(), color: this.color, bg: this.textBg };
		const s = this.view.scale;
		const px = Math.max(12, size * s);
		const { w, h } = this.measure(this.textInput.value || this.textInput.placeholder, px);
		const pad = bg ? px * 0.35 : 4;
		this.textInput.setCssStyles({
			left: `${this.view.x + at.x * s - pad}px`,
			top: `${this.view.y + at.y * s - pad}px`,
			font: textFont(px),
			fontFamily: ANNOTATION_FONT,
			lineHeight: String(LINE_HEIGHT),
			width: `${Math.ceil(w + 2 * pad + px)}px`,
			height: `${Math.ceil(h + 2 * pad + 2)}px`,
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
		const old = this.scene.objs[at.editIndex];
		if (old?.kind === "text") {
			if (!text) {
				this.selected = -1;
				this.setObjs(this.scene.objs.filter((_, i) => i !== at.editIndex));
			} else if (text !== old.text) this.setObjs(this.replaceObj(at.editIndex, { ...old, text }));
		} else if (text.trim()) {
			this.setObjs([...this.scene.objs, { kind: "text", x: at.x, y: at.y, text, color: this.color, size: this.textSize(), bg: this.textBg }]);
			this.selected = this.scene.objs.length - 1;
		} else this.selected = -1;
		this.refresh();
		this.render();
	}

	private cancelText(): void {
		this.textAt = null;
		this.textInput.addClass("nis-hidden");
		this.render();
	}

	// ── selected annotation ────────────────────────────────────────────

	private deleteSelected(): void {
		if (!this.selectedObj()) return;
		const objs = this.scene.objs.filter((_, i) => i !== this.selected);
		this.selected = -1;
		this.setObjs(objs);
		this.say(this.toolHint());
	}

	/** The scene made by the last arrow-key press, and when: a run of presses is one undo step. */
	private nudged: { scene: Scene; at: number } | null = null;

	/** Move the selected annotation with the arrow keys, by (dx, dy) pixels as seen on screen. */
	private nudge(dx: number, dy: number): void {
		const o = this.selectedObj();
		if (!o || this.tool === "crop" || this.drag) return;
		const step = Math.max(1, Math.round(1 / this.view.scale));
		const scene = { frame: this.scene.frame, objs: this.replaceObj(this.selected, moved(o, dx * step, dy * step)) };
		const now = Date.now();
		if (this.nudged?.scene === this.scene && now - this.nudged.at < 800) {
			this.history.replace(scene);
			this.render();
		} else this.push(scene);
		this.nudged = { scene, at: now };
	}

	// ── rotate, flip, crop ─────────────────────────────────────────────

	private turn(turn: Turn): void {
		if (this.saving) return;
		if (this.textAt) this.commitText();
		const { frame, objs } = this.scene;
		this.push({ frame: turnFrame(turn, frame, this.painter.size), objs: objs.map((o) => turned(o, turn, this.size, this.measure)) });
		this.resetCropBox();
		this.showAll();
	}

	private whole(): Rect {
		return { x: 0, y: 0, w: this.size.w, h: this.size.h };
	}

	/** After the picture changed size (rotate, undo…), start the box again from the whole picture. */
	private resetCropBox(): void {
		if (this.tool !== "crop") return;
		this.cropRect = this.whole();
		if (this.cropRatio) this.setCropRatio(this.cropRatioKey);
		this.placeCrop();
	}

	private setCropRatio(key: string): void {
		const [a, b] = key.split(":").map(Number);
		this.cropRatioKey = key;
		this.cropRatio = key === "original" ? this.size.w / this.size.h : a > 0 && b > 0 ? a / b : null;
		if (this.cropRatio) this.cropRect = boxOfRatio(this.cropRect ?? this.whole(), this.cropRatio, this.size);
		this.placeCrop();
	}

	/** Place the crop box (an element over the canvas, so its handles may stick out past the picture). */
	private placeCrop(): void {
		const r = this.cropRect;
		this.cropBox.toggleClass("nis-hidden", !r);
		if (!r) return;
		const { scale: s, x, y } = this.view;
		this.cropBox.setCssStyles({ left: `${x + r.x * s}px`, top: `${y + r.y * s}px`, width: `${r.w * s}px`, height: `${r.h * s}px` });
		this.cropBox.toggleClass("is-locked", this.cropRatio !== null);
		this.cropBox.toggleClass("is-full", isWhole(r, this.size));
		this.cropBox.toggleClass("is-dragging", !!this.cropDrag?.moved);
		this.controls.showCrop(r.w, r.h, this.cropRatioKey);
	}

	private startCropDrag(e: PointerEvent, target: HTMLElement): void {
		const r = this.cropRect ?? this.whole();
		// on the picture outside the box (or anywhere while the box is the whole picture): draw a new one
		const handle = (target.dataset?.handle as CropHandle | undefined) ?? (target === this.cropBox && !isWhole(r, this.size) ? "move" : "new");
		e.preventDefault();
		this.stage.setPointerCapture(e.pointerId);
		this.cropDrag = { handle, start: this.toPicture(e, handle === "new"), orig: r, moved: false };
	}

	private dragCrop(e: PointerEvent, d: NonNullable<ImageEditorModal["cropDrag"]>): void {
		const p = this.toPicture(e, d.handle === "new");
		const s = this.view.scale;
		if (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) * s < 3) return;
		d.moved = true;
		// a fixed proportion, or Shift: corners keep the box's shape, a new box is square
		const free = e.shiftKey ? (d.handle.length === 2 ? d.orig.w / d.orig.h : d.handle === "new" ? 1 : null) : null;
		const min = Math.min(this.size.w, this.size.h, Math.max(2, 24 / s));
		this.cropRect = dragBox(d.handle, d.orig, d.start, p, this.size, this.cropRatio ?? free, min);
		this.placeCrop();
	}

	private endCropDrag(d: NonNullable<ImageEditorModal["cropDrag"]>): void {
		this.cropDrag = null;
		const s = this.view.scale;
		const r = this.cropRect;
		// a click (or a tiny box) outside the box keeps the box as it was
		if (d.handle === "new" && (!d.moved || !r || r.w * s < 6 || r.h * s < 6)) this.cropRect = d.orig;
		this.placeCrop();
	}

	private applyCrop(): void {
		const r = this.cropRect;
		if (!r) return;
		if (!isWhole(r, this.size)) {
			const { frame, objs } = this.scene;
			const next = cropFrame(frame, r);
			const { crop } = next;
			this.selected = -1;
			this.push({ frame: next, objs: cropped([...objs], { x: crop.x - frame.crop.x, y: crop.y - frame.crop.y, w: crop.w, h: crop.h }, this.measure) });
			this.setTool(this.prevTool);
			this.showAll();
		} else this.setTool(this.prevTool);
	}

	/** Leave crop mode without changing the picture. */
	private cancelCrop(): void {
		if (this.tool === "crop") this.setTool(this.prevTool);
	}

	// ── copy & save ────────────────────────────────────────────────────

	/** Finish what is half done: a text being typed, a crop box that was adjusted but not applied. */
	private settle(): void {
		if (this.textAt) this.commitText();
		if (this.tool === "crop") this.applyCrop();
	}

	/** Copy the edited picture (full size) to the clipboard, e.g. to paste it into a chat. */
	private async copyResult(): Promise<void> {
		this.settle();
		const canvas = this.painter.render(this.scene);
		try {
			await copyCanvas(canvas);
			this.say(t("copied"));
		} catch (err) {
			console.error("Image Studio: copy failed", err);
			this.say(t("copyFailed"), true);
		} finally {
			release(canvas);
		}
	}

	private async encode(): Promise<EditedImage> {
		const { scene } = this;
		if (this.encoded?.scene === scene) return this.encoded.image;
		const { output } = this.opts;
		// JPEG has no transparency: put transparent parts on white instead of black
		const canvas = this.painter.render(scene, output.maxEdge, output.mime === "image/jpeg" ? "#ffffff" : "");
		try {
			const image = await encodeCanvas(canvas, output);
			this.encoded = { scene, image };
			return image;
		} finally {
			release(canvas);
		}
	}

	private async save(handler: SaveHandler = this.opts.save): Promise<void> {
		if (this.saving) return;
		this.settle();
		if (!this.dirty) {
			this.close();
			return;
		}
		const run = new AbortController();
		this.saving = run;
		this.controls.setBusy(true);
		this.controls.offer(null, null);
		try {
			const image = await this.encode();
			await handler(image, (text) => run.signal.aborted || this.say(text), run.signal);
			if (!run.signal.aborted) {
				this.saving = null;
				this.close();
			}
		} catch (err) {
			if (run.signal.aborted) return;
			this.say(err instanceof Error ? err.message : String(err), true);
			const instead = err instanceof SaveProblem ? err.instead : undefined;
			if (instead) this.controls.offer(instead.label, () => void this.save(instead.save));
		} finally {
			this.saving = null;
			if (!run.signal.aborted) this.controls.setBusy(false);
		}
	}
}
