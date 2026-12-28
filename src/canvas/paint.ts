import { type Frame, type Rect, frameMatrix, normRect, sourceRect } from "./geometry";
import { type MeasureText, type Mosaic, type Obj, type ObjOf, boundsOf, isMosaic, textPad } from "./objects";

/** A font stack that looks good for Chinese, Japanese and Korean as well as Latin text. */
export const ANNOTATION_FONT =
	'"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", ' +
	'"Noto Sans", system-ui, -apple-system, "Segoe UI", sans-serif';
export const LINE_HEIGHT = 1.25;

export const textFont = (size: number): string => `600 ${size}px ${ANNOTATION_FONT}`;

/** The picture being edited: decoded once, never changed. */
export type Source = ImageBitmap | HTMLCanvasElement;

/** What is drawn: how the picture is shown, and the annotations on it. */
export interface Scene {
	frame: Frame;
	objs: readonly Obj[];
}

/** Where the picture is on a canvas: device pixels per picture pixel, and its top-left corner. */
interface Place {
	k: number;
	x: number;
	y: number;
}

export function newCanvas(doc: Document, w: number, h: number): HTMLCanvasElement {
	const c = doc.createElement("canvas");
	c.width = Math.max(1, Math.round(w));
	c.height = Math.max(1, Math.round(h));
	return c;
}

export function ctx2d(c: HTMLCanvasElement): CanvasRenderingContext2D {
	const ctx = c.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is not available");
	return ctx;
}

/** Give a canvas's or bitmap's memory back now, instead of whenever the garbage collector gets to it. */
export function release(picture: Source | null | undefined): void {
	if (!picture) return;
	if ("close" in picture) picture.close();
	else picture.width = picture.height = 0;
}

export function measureWith(ctx: CanvasRenderingContext2D): MeasureText {
	return (text, size) => {
		ctx.save();
		ctx.font = textFont(size);
		const lines = text.split("\n");
		const w = Math.max(...lines.map((l) => ctx.measureText(l).width), size * 0.5);
		ctx.restore();
		return { w, h: lines.length * size * LINE_HEIGHT };
	};
}

// ── color ──────────────────────────────────────────────────────────────

function luminance(color: string): number {
	const n = parseInt(color.slice(1), 16);
	return 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
}

/** Contrasting outline for text, so it stays readable on any picture. */
const outlineFor = (color: string): string => (luminance(color) > 150 ? "rgba(0,0,0,0.75)" : "rgba(255,255,255,0.9)");

/** Text color on a filled background of `color`. */
export const inkOn = (color: string): string => (luminance(color) > 165 ? "#1a1a1a" : "#ffffff");

// ── annotations ────────────────────────────────────────────────────────

/** A smooth path through freehand points. */
function tracePath(ctx: CanvasRenderingContext2D, p: readonly number[]): void {
	ctx.beginPath();
	ctx.moveTo(p[0], p[1]);
	if (p.length === 2) ctx.lineTo(p[0] + 0.01, p[1]);
	else if (p.length === 4) ctx.lineTo(p[2], p[3]);
	else {
		for (let i = 2; i < p.length - 2; i += 2) ctx.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2);
		ctx.lineTo(p[p.length - 2], p[p.length - 1]);
	}
}

function paintArrow(ctx: CanvasRenderingContext2D, o: ObjOf<"arrow">): void {
	const ang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1);
	const len = Math.hypot(o.x2 - o.x1, o.y2 - o.y1);
	const head = Math.min(len * 0.6, Math.max(10, o.width * 4.5));
	ctx.strokeStyle = ctx.fillStyle = o.color;
	ctx.lineWidth = o.width;
	ctx.lineCap = "round";
	ctx.beginPath();
	ctx.moveTo(o.x1, o.y1);
	ctx.lineTo(o.x2 - Math.cos(ang) * head * 0.8, o.y2 - Math.sin(ang) * head * 0.8);
	ctx.stroke();
	ctx.beginPath();
	ctx.moveTo(o.x2, o.y2);
	ctx.lineTo(o.x2 - Math.cos(ang - 0.45) * head, o.y2 - Math.sin(ang - 0.45) * head);
	ctx.lineTo(o.x2 - Math.cos(ang + 0.45) * head, o.y2 - Math.sin(ang + 0.45) * head);
	ctx.closePath();
	ctx.fill();
}

function paintShape(ctx: CanvasRenderingContext2D, o: ObjOf<"rect" | "ellipse">): void {
	const r = normRect(o);
	ctx.strokeStyle = o.color;
	ctx.lineWidth = o.width;
	ctx.lineJoin = "round";
	if (o.kind === "rect") {
		ctx.strokeRect(r.x, r.y, r.w, r.h);
		return;
	}
	ctx.beginPath();
	ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(0.5, r.w / 2), Math.max(0.5, r.h / 2), 0, 0, Math.PI * 2);
	ctx.stroke();
}

/** A smooth freehand line (a highlighter is wide and see-through). */
function paintPen(ctx: CanvasRenderingContext2D, o: ObjOf<"pen">): void {
	if (o.pts.length < 2) return;
	ctx.strokeStyle = o.color;
	ctx.lineWidth = o.width;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	if (o.highlight) ctx.globalAlpha = 0.4;
	tracePath(ctx, o.pts);
	ctx.stroke();
}

function roundRectPath(ctx: CanvasRenderingContext2D, { x, y, w, h }: Rect, radius: number): void {
	const r = Math.min(radius, w / 2, h / 2);
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.arcTo(x + w, y, x + w, y + h, r);
	ctx.arcTo(x + w, y + h, x, y + h, r);
	ctx.arcTo(x, y + h, x, y, r);
	ctx.arcTo(x, y, x + w, y, r);
	ctx.closePath();
}

function paintText(ctx: CanvasRenderingContext2D, o: ObjOf<"text">): void {
	const lh = o.size * LINE_HEIGHT;
	const box = boundsOf(o, measureWith(ctx));
	ctx.font = textFont(o.size);
	ctx.textBaseline = "middle";
	const each = (draw: (line: string, x: number, y: number) => void) => o.text.split("\n").forEach((l, i) => draw(l, o.x, o.y + i * lh + lh / 2));
	ctx.fillStyle = o.color;
	if (textPad(o)) {
		roundRectPath(ctx, box, o.size * 0.3);
		ctx.fill();
		ctx.fillStyle = inkOn(o.color);
	} else {
		ctx.lineJoin = "round";
		ctx.lineWidth = Math.max(2, o.size / 7);
		ctx.strokeStyle = outlineFor(o.color);
		each((l, x, y) => ctx.strokeText(l, x, y));
	}
	each((l, x, y) => ctx.fillText(l, x, y));
}

/** A numbered marker: a filled circle with a white ring and the number. */
function paintStep(ctx: CanvasRenderingContext2D, o: ObjOf<"step">, k: number): void {
	const r = o.size;
	// (shadows are measured in canvas pixels, whatever the scale)
	ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
	ctx.shadowBlur = r * 0.35 * k;
	ctx.shadowOffsetY = r * 0.08 * k;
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
}

/** Everything but the mosaics, which belong to the picture. `k`: canvas pixels per picture pixel. */
export function paintAnnotations(ctx: CanvasRenderingContext2D, objs: readonly Obj[], k: number): void {
	for (const o of objs) {
		ctx.save();
		if (o.kind === "arrow") paintArrow(ctx, o);
		else if (o.kind === "rect" || o.kind === "ellipse") paintShape(ctx, o);
		else if (o.kind === "pen") paintPen(ctx, o);
		else if (o.kind === "text") paintText(ctx, o);
		else if (o.kind === "step") paintStep(ctx, o, k);
		ctx.restore();
	}
}

// ── the picture ────────────────────────────────────────────────────────

/** Pictures above this many pixels are drawn from a smaller copy while they are shown small. */
const COPY_FROM = 4_000_000;
/** Pixelated copies kept (one per mosaic size; they are tiny). */
const PIXELATED_KEPT = 6;

/**
 * Draws the picture and its mosaics, on screen and for export.
 *
 * It holds the only full-size copy of the picture. Everything else is at most as large as the screen:
 * a scratch canvas shared by all mosaics, and half- and quarter-size copies of very large pictures.
 */
export class Painter {
	private smaller: HTMLCanvasElement[] = [];
	private pixelated = new Map<string, HTMLCanvasElement>();
	private scratch: HTMLCanvasElement | null = null;

	constructor(
		private source: Source,
		private doc: Document,
	) {}

	get size(): { w: number; h: number } {
		return { w: this.source.width, h: this.source.height };
	}

	/** Drop everything made from the source; it is made again when needed. */
	forget(): void {
		release(this.scratch);
		this.smaller.forEach(release);
		this.pixelated.forEach(release);
		this.scratch = null;
		this.smaller = [];
		this.pixelated.clear();
	}

	/** Free all memory. The painter can't be used any more. */
	dispose(): void {
		this.forget();
		release(this.source);
	}

	/** The smallest copy that still has every pixel needed at `k` canvas pixels per picture pixel. */
	private copyFor(k: number): CanvasImageSource & { width: number; height: number } {
		if (this.source.width * this.source.height < COPY_FROM) return this.source;
		let from: Source = this.source;
		for (let level = 0; level < 2 && k <= 0.5 ** (level + 1); level++) {
			let half: HTMLCanvasElement | undefined = this.smaller[level];
			if (!half) {
				half = newCanvas(this.doc, from.width / 2, from.height / 2);
				const ctx = ctx2d(half);
				ctx.imageSmoothingQuality = "high";
				ctx.drawImage(from, 0, 0, half.width, half.height);
				this.smaller[level] = half;
			}
			from = half;
		}
		return from;
	}

	/** The picture as `frame` shows it, at its place on the canvas. */
	private drawPicture(ctx: CanvasRenderingContext2D, frame: Frame, at: Place): void {
		const image = this.copyFor(at.k);
		const s = image.width / this.source.width;
		const t = image.height / this.source.height;
		const r = sourceRect(frame, this.size);
		ctx.save();
		ctx.transform(at.k, 0, 0, at.k, at.x, at.y);
		ctx.transform(...frameMatrix(frame, this.size));
		// individual pixels only when zoomed in far (precise work); smooth otherwise
		ctx.imageSmoothingEnabled = at.k < 4;
		ctx.imageSmoothingQuality = "high";
		ctx.drawImage(image, r.x * s, r.y * t, r.w * s, r.h * t, r.x, r.y, r.w, r.h);
		ctx.restore();
	}

	/** The picture shrunk to one pixel per mosaic cell. */
	private cells(frame: Frame, cell: number): HTMLCanvasElement {
		const { turns, mirror, crop } = frame;
		const key = [turns, mirror, crop.x, crop.y, crop.w, crop.h, cell].join();
		let small = this.pixelated.get(key);
		if (!small) {
			const cols = Math.ceil(crop.w / cell);
			const rows = Math.ceil(crop.h / cell);
			small = newCanvas(this.doc, cols, rows);
			const ctx = ctx2d(small);
			// The last row and column may reach beyond the picture. Without something behind them they
			// would be part transparent.
			ctx.save();
			ctx.beginPath();
			ctx.rect(cols - 1, 0, 1, rows);
			ctx.rect(0, rows - 1, cols, 1);
			ctx.clip();
			ctx.scale((cols * cell) / crop.w, (rows * cell) / crop.h);
			this.drawPicture(ctx, frame, { k: 1 / cell, x: 0, y: 0 });
			ctx.restore();
			this.drawPicture(ctx, frame, { k: 1 / cell, x: 0, y: 0 });
			this.pixelated.set(key, small);
			if (this.pixelated.size > PIXELATED_KEPT) {
				const oldest = this.pixelated.keys().next().value as string;
				release(this.pixelated.get(oldest));
				this.pixelated.delete(oldest);
			}
		}
		return small;
	}

	/**
	 * Mosaics: the pixelated picture, shown through the shapes that were drawn. All shapes of one cell
	 * size are drawn together, so their number costs neither memory nor much time.
	 *
	 * What was there is taken away first. Merely painted over, a see-through picture (say, dark text on a
	 * transparent background) would still be readable under its own mosaic.
	 */
	mosaics(ctx: CanvasRenderingContext2D, frame: Frame, objs: readonly Obj[], at: Place): void {
		const byCell = new Map<number, Mosaic[]>();
		for (const o of objs) if (isMosaic(o)) byCell.set(o.cell, [...(byCell.get(o.cell) ?? []), o]);
		for (const [cell, list] of byCell) {
			const boxes = list.map((o) => boundsOf(o, () => ({ w: 0, h: 0 })));
			// the part of the canvas they cover
			const x0 = Math.max(0, Math.floor(at.x + at.k * Math.max(0, Math.min(...boxes.map((b) => b.x)))) - 1);
			const y0 = Math.max(0, Math.floor(at.y + at.k * Math.max(0, Math.min(...boxes.map((b) => b.y)))) - 1);
			const x1 = Math.min(ctx.canvas.width, Math.ceil(at.x + at.k * Math.min(frame.crop.w, Math.max(...boxes.map((b) => b.x + b.w)))) + 1);
			const y1 = Math.min(ctx.canvas.height, Math.ceil(at.y + at.k * Math.min(frame.crop.h, Math.max(...boxes.map((b) => b.y + b.h)))) + 1);
			const w = x1 - x0;
			const h = y1 - y0;
			if (w < 1 || h < 1) continue;

			const mask = this.scratchOf(w, h);
			const m = ctx2d(mask);
			m.setTransform(1, 0, 0, 1, 0, 0);
			m.globalCompositeOperation = "source-over";
			m.clearRect(0, 0, mask.width, mask.height);
			m.setTransform(at.k, 0, 0, at.k, at.x - x0, at.y - y0);
			m.fillStyle = m.strokeStyle = "#000";
			m.lineCap = m.lineJoin = "round";
			for (const o of list) {
				if (o.kind === "mosaic") {
					// whole pixels, so that no half-covered edge lets the picture shine through
					const r = normRect(o);
					const x = Math.floor(r.x);
					const y = Math.floor(r.y);
					m.fillRect(x, y, Math.ceil(r.x + r.w) - x, Math.ceil(r.y + r.h) - y);
				} else if (o.pts.length >= 2) {
					m.lineWidth = o.width;
					tracePath(m, o.pts);
					m.stroke();
				}
			}
			ctx.save();
			// not beyond the picture's edge
			ctx.setTransform(at.k, 0, 0, at.k, at.x, at.y);
			ctx.beginPath();
			ctx.rect(0, 0, frame.crop.w, frame.crop.h);
			ctx.clip();
			ctx.setTransform(1, 0, 0, 1, 0, 0);
			ctx.globalCompositeOperation = "destination-out";
			ctx.drawImage(mask, 0, 0, w, h, x0, y0, w, h);

			m.globalCompositeOperation = "source-in";
			m.imageSmoothingEnabled = false;
			const small = this.cells(frame, cell);
			m.drawImage(small, 0, 0, small.width * cell, small.height * cell);
			// (adds up exactly with what is left at the soft edges of a brush stroke)
			ctx.globalCompositeOperation = "lighter";
			ctx.drawImage(mask, 0, 0, w, h, x0, y0, w, h);
			ctx.restore();
		}
	}

	/** One canvas for all masks; it only grows. */
	private scratchOf(w: number, h: number): HTMLCanvasElement {
		this.scratch ??= newCanvas(this.doc, w, h);
		if (this.scratch.width < w) this.scratch.width = w;
		if (this.scratch.height < h) this.scratch.height = h;
		return this.scratch;
	}

	/**
	 * The picture with its mosaics: everything that stays the same while annotations are drawn. The
	 * canvas has to be empty where it goes; what belongs behind the picture is painted afterwards, with
	 * "destination-over".
	 */
	ground(ctx: CanvasRenderingContext2D, scene: Scene, at: Place): void {
		this.drawPicture(ctx, scene.frame, at);
		this.mosaics(ctx, scene.frame, scene.objs, at);
	}

	/**
	 * The finished picture in a new canvas, for saving or copying. `maxEdge` limits its longest side
	 * (0: full size); `paper` is the color behind transparent parts.
	 */
	render(scene: Scene, maxEdge = 0, paper = ""): HTMLCanvasElement {
		const { w, h } = scene.frame.crop;
		const k = maxEdge ? Math.min(1, maxEdge / Math.max(w, h)) : 1;
		const canvas = newCanvas(this.doc, w * k, h * k);
		const ctx = ctx2d(canvas);
		this.ground(ctx, scene, { k, x: 0, y: 0 });
		if (paper) {
			ctx.globalCompositeOperation = "destination-over";
			ctx.fillStyle = paper;
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			ctx.globalCompositeOperation = "source-over";
		}
		ctx.setTransform(k, 0, 0, k, 0, 0);
		paintAnnotations(ctx, scene.objs, k);
		// a mask as large as the whole picture isn't needed on screen
		release(this.scratch);
		this.scratch = null;
		return canvas;
	}
}
