/** Plain geometry for the image editor. Nothing here touches the page, so all of it is unit-tested. */

export interface Pt {
	x: number;
	y: number;
}

export interface Size {
	w: number;
	h: number;
}

export interface Rect extends Pt, Size {}

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** The same rectangle with a positive width and height. */
export function normRect(r: Rect): Rect {
	return { x: Math.min(r.x, r.x + r.w), y: Math.min(r.y, r.y + r.h), w: Math.abs(r.w), h: Math.abs(r.h) };
}

export function overlaps(a: Rect, b: Rect): boolean {
	return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len2 = dx * dx + dy * dy;
	const k = len2 ? clamp(((px - x1) * dx + (py - y1) * dy) / len2, 0, 1) : 0;
	return Math.hypot(px - (x1 + k * dx), py - (y1 + k * dy));
}

/** Snap a direction to multiples of 15° (Shift while drawing an arrow or a straight line). */
export function snapAngle(x0: number, y0: number, x: number, y: number): Pt {
	const len = Math.hypot(x - x0, y - y0);
	const step = Math.PI / 12;
	const a = Math.round(Math.atan2(y - y0, x - x0) / step) * step;
	return { x: x0 + Math.cos(a) * len, y: y0 + Math.sin(a) * len };
}

// ── the picture as it is shown: turned, mirrored, cropped ──────────────

/**
 * How the source picture is shown. The source itself is never changed: rotating, flipping and
 * cropping only change these few numbers, so they cost no memory and no quality, and can be undone.
 *
 * Read as: mirror the source left to right (if `mirror`), turn it clockwise `turns` times by 90°,
 * then keep the part `crop` of the result.
 */
export interface Frame {
	turns: number;
	mirror: boolean;
	crop: Rect;
}

/** What a step does to every point of the picture. */
export type Turn = "cw" | "ccw" | "flip";

export const wholeFrame = (source: Size): Frame => ({ turns: 0, mirror: false, crop: { x: 0, y: 0, w: source.w, h: source.h } });

export const sameFrame = (a: Frame, b: Frame): boolean =>
	a.turns === b.turns && a.mirror === b.mirror && a.crop.x === b.crop.x && a.crop.y === b.crop.y && a.crop.w === b.crop.w && a.crop.h === b.crop.h;

/** Size of the source after turning, before cropping. */
const turnedSize = (f: Frame, source: Size): Size => (f.turns % 2 ? { w: source.h, h: source.w } : source);

/** Where a point of a picture of this size ends up. */
export function turnPoint(turn: Turn, { w, h }: Size, p: Pt): Pt {
	if (turn === "cw") return { x: h - p.y, y: p.x };
	if (turn === "ccw") return { x: p.y, y: w - p.x };
	return { x: w - p.x, y: p.y };
}

export function turnRect(turn: Turn, size: Size, r: Rect): Rect {
	const a = turnPoint(turn, size, r);
	const b = turnPoint(turn, size, { x: r.x + r.w, y: r.y + r.h });
	return normRect({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y });
}

export function turnFrame(turn: Turn, f: Frame, source: Size): Frame {
	const crop = turnRect(turn, turnedSize(f, source), f.crop);
	if (turn === "flip") return { turns: (4 - f.turns) % 4, mirror: !f.mirror, crop };
	return { turns: (f.turns + (turn === "cw" ? 1 : 3)) % 4, mirror: f.mirror, crop };
}

/** Keep only this part of the picture as shown now (whole pixels). */
export function cropFrame(f: Frame, r: Rect): Frame {
	const x = clamp(Math.round(r.x), 0, f.crop.w - 1);
	const y = clamp(Math.round(r.y), 0, f.crop.h - 1);
	return {
		...f,
		crop: { x: f.crop.x + x, y: f.crop.y + y, w: clamp(Math.round(r.w), 1, f.crop.w - x), h: clamp(Math.round(r.h), 1, f.crop.h - y) },
	};
}

export type Matrix = [a: number, b: number, c: number, d: number, e: number, f: number];

/** The canvas transform that takes the source's pixels to the picture's pixels. */
export function frameMatrix(f: Frame, source: Size): Matrix {
	const at = (p: Pt): Pt => {
		let q = p;
		let size = source;
		if (f.mirror) q = turnPoint("flip", size, q);
		for (let i = 0; i < f.turns; i++) {
			q = turnPoint("cw", size, q);
			size = { w: size.h, h: size.w };
		}
		return { x: q.x - f.crop.x, y: q.y - f.crop.y };
	};
	const o = at({ x: 0, y: 0 });
	const i = at({ x: 1, y: 0 });
	const j = at({ x: 0, y: 1 });
	return [i.x - o.x, i.y - o.y, j.x - o.x, j.y - o.y, o.x, o.y];
}

/** The part of the source that is shown. */
export function sourceRect(f: Frame, source: Size): Rect {
	const [a, b, c, d, e, g] = frameMatrix(f, source);
	// the linear part only swaps and negates axes, so its inverse is its transpose
	const back = (x: number, y: number): Pt => ({ x: a * (x - e) + b * (y - g), y: c * (x - e) + d * (y - g) });
	const p = back(0, 0);
	const q = back(f.crop.w, f.crop.h);
	return normRect({ x: p.x, y: p.y, w: q.x - p.x, h: q.y - p.y });
}

// ── zoom and pan ───────────────────────────────────────────────────────

/** Zoom factor, and position of the picture's top-left corner in the stage (CSS pixels). */
export interface View extends Pt {
	scale: number;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

/** The whole picture in view, at most at 100 %. */
export function fitView(stage: Size, picture: Size, margin: number): View {
	const scale = clamp(Math.min(1, (stage.w - 2 * margin) / picture.w, (stage.h - 2 * margin) / picture.h), MIN_ZOOM, 1);
	return { scale, x: (stage.w - picture.w * scale) / 2, y: (stage.h - picture.h * scale) / 2 };
}

/** Keep at least a strip of the picture on the stage. */
export function keepInView(v: View, stage: Size, picture: Size, strip = 48): View {
	const w = picture.w * v.scale;
	const h = picture.h * v.scale;
	return {
		scale: v.scale,
		x: clamp(v.x, Math.min(strip - w, (stage.w - w) / 2), Math.max(stage.w - strip, (stage.w - w) / 2)),
		y: clamp(v.y, Math.min(strip - h, (stage.h - h) / 2), Math.max(stage.h - strip, (stage.h - h) / 2)),
	};
}

/** Zoom to `scale`, keeping the point `at` of the stage still. */
export function zoomView(v: View, scale: number, at: Pt): View {
	const s = clamp(scale, MIN_ZOOM, MAX_ZOOM);
	return { scale: s, x: at.x - ((at.x - v.x) / v.scale) * s, y: at.y - ((at.y - v.y) / v.scale) * s };
}

// ── the crop box ───────────────────────────────────────────────────────

/** What a crop drag changes: an edge, a corner, the whole box, or a newly drawn box. */
export type CropHandle = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se" | "move" | "new";

export const isWhole = (r: Rect, { w, h }: Size): boolean => r.x < 0.5 && r.y < 0.5 && r.w > w - 1 && r.h > h - 1;

/** The largest box of this proportion that fits, centred where the box is now. */
export function boxOfRatio(r: Rect, ratio: number, { w: W, h: H }: Size): Rect {
	let w = W;
	let h = W / ratio;
	if (h > H) {
		h = H;
		w = H * ratio;
	}
	return { x: clamp(r.x + r.w / 2 - w / 2, 0, W - w), y: clamp(r.y + r.h / 2 - h / 2, 0, H - h), w, h };
}

/** A box from a fixed corner towards a point, kept inside the picture, optionally with a fixed proportion. */
export function boxFrom(corner: Pt, to: Pt, picture: Size, ratio: number | null, min: number, dirX?: 1 | -1, dirY?: 1 | -1): Rect {
	const sx = dirX ?? (to.x >= corner.x ? 1 : -1);
	const sy = dirY ?? (to.y >= corner.y ? 1 : -1);
	const maxW = sx > 0 ? picture.w - corner.x : corner.x;
	const maxH = sy > 0 ? picture.h - corner.y : corner.y;
	if (maxW <= 0 || maxH <= 0) return { ...corner, w: 0, h: 0 }; // from the very edge outwards
	let w = clamp((to.x - corner.x) * sx, Math.min(min, maxW), maxW);
	let h = clamp((to.y - corner.y) * sy, Math.min(min, maxH), maxH);
	const shape = (r: number) => {
		if (w / h > r) w = h * r;
		else h = w / r;
	};
	if (ratio) {
		shape(ratio);
		if (w < min || h < min) {
			const k = Math.max(min / w, min / h);
			w = Math.min(w * k, maxW);
			h = Math.min(h * k, maxH);
			shape(ratio);
		}
	}
	return { x: sx > 0 ? corner.x : corner.x - w, y: sy > 0 ? corner.y : corner.y - h, w, h };
}

/** The crop box after dragging one of its handles from `start` to `p`. (With a fixed proportion there are only corners to drag.) */
export function dragBox(handle: CropHandle, box: Rect, start: Pt, p: Pt, picture: Size, ratio: number | null, min: number): Rect {
	const { w: W, h: H } = picture;
	const dx = p.x - start.x;
	const dy = p.y - start.y;
	const right = box.x + box.w;
	const bottom = box.y + box.h;
	switch (handle) {
		case "move":
			return { ...box, x: clamp(box.x + dx, 0, W - box.w), y: clamp(box.y + dy, 0, H - box.h) };
		case "new":
			return boxFrom(start, p, picture, ratio, 1);
		case "n": {
			const y = clamp(box.y + dy, 0, bottom - min);
			return { ...box, y, h: bottom - y };
		}
		case "s":
			return { ...box, h: clamp(bottom + dy, box.y + min, H) - box.y };
		case "w": {
			const x = clamp(box.x + dx, 0, right - min);
			return { ...box, x, w: right - x };
		}
		case "e":
			return { ...box, w: clamp(right + dx, box.x + min, W) - box.x };
		default: {
			// a corner: the opposite one stays put
			const west = handle.includes("w");
			const north = handle.includes("n");
			const fixed = { x: west ? right : box.x, y: north ? bottom : box.y };
			const to = { x: (west ? box.x : right) + dx, y: (north ? box.y : bottom) + dy };
			return boxFrom(fixed, to, picture, ratio, min, west ? -1 : 1, north ? -1 : 1);
		}
	}
}
