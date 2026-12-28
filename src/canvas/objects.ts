import { type Pt, type Rect, type Size, type Turn, clamp, distToSegment, normRect, overlaps, snapAngle, turnPoint, turnRect } from "./geometry";

/** Annotations, in pixels of the picture as shown. They are never changed, only replaced by new ones. */
export type Obj =
	| { kind: "arrow"; x1: number; y1: number; x2: number; y2: number; color: string; width: number }
	| { kind: "rect"; x: number; y: number; w: number; h: number; color: string; width: number }
	| { kind: "ellipse"; x: number; y: number; w: number; h: number; color: string; width: number }
	| { kind: "pen"; pts: number[]; color: string; width: number; highlight: boolean }
	| { kind: "text"; x: number; y: number; text: string; color: string; size: number; bg: boolean }
	| { kind: "step"; x: number; y: number; n: number; color: string; size: number }
	| { kind: "mosaic"; x: number; y: number; w: number; h: number; cell: number }
	/** mosaic painted with a brush along a freehand line */
	| { kind: "mosaicPen"; pts: number[]; width: number; cell: number };

export type ObjOf<K extends Obj["kind"]> = Extract<Obj, { kind: K }>;
export type Stroke = ObjOf<"pen" | "mosaicPen">;
export type Mosaic = ObjOf<"mosaic" | "mosaicPen">;

export const isStroke = (o: Obj): o is Stroke => o.kind === "pen" || o.kind === "mosaicPen";
export const isMosaic = (o: Obj): o is Mosaic => o.kind === "mosaic" || o.kind === "mosaicPen";

/** Size of a (multi-line) text without its background (measuring needs a canvas, so it is handed in). */
export type MeasureText = (text: string, size: number) => Size;

/** Room between a text and the edge of its background. */
export const textPad = (o: ObjOf<"text">): number => (o.bg ? o.size * 0.35 : 0);

/** A control point of the selected annotation. */
export interface Handle extends Pt {
	id: string;
}

export function boundsOf(o: Obj, measure: MeasureText): Rect {
	switch (o.kind) {
		case "arrow": {
			const p = o.width * 2;
			const r = normRect({ x: o.x1, y: o.y1, w: o.x2 - o.x1, h: o.y2 - o.y1 });
			return { x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p };
		}
		case "pen":
		case "mosaicPen": {
			let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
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
			const { w, h } = measure(o.text, o.size);
			const pad = textPad(o);
			return { x: o.x - pad, y: o.y - pad, w: w + 2 * pad, h: h + 2 * pad };
		}
		case "step":
			return { x: o.x - o.size, y: o.y - o.size, w: 2 * o.size, h: 2 * o.size };
		default:
			return normRect(o);
	}
}

export function moved(o: Obj, dx: number, dy: number): Obj {
	if (o.kind === "arrow") return { ...o, x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy };
	if (isStroke(o)) return { ...o, pts: o.pts.map((v, i) => v + (i % 2 === 0 ? dx : dy)) };
	return { ...o, x: o.x + dx, y: o.y + dy };
}

/** The annotation after the picture under it was rotated or flipped. Texts and numbers stay upright and readable. */
export function turned(o: Obj, turn: Turn, picture: Size, measure: MeasureText): Obj {
	const at = (x: number, y: number) => turnPoint(turn, picture, { x, y });
	switch (o.kind) {
		case "arrow": {
			const a = at(o.x1, o.y1);
			const b = at(o.x2, o.y2);
			return { ...o, x1: a.x, y1: a.y, x2: b.x, y2: b.y };
		}
		case "pen":
		case "mosaicPen": {
			const pts: number[] = [];
			for (let i = 0; i < o.pts.length; i += 2) {
				const p = at(o.pts[i], o.pts[i + 1]);
				pts.push(p.x, p.y);
			}
			return { ...o, pts };
		}
		case "step":
			return { ...o, ...at(o.x, o.y) };
		case "text": {
			// its middle moves with the picture
			const { w, h } = measure(o.text, o.size);
			const c = at(o.x + w / 2, o.y + h / 2);
			return { ...o, x: c.x - w / 2, y: c.y - h / 2 };
		}
		default:
			return { ...o, ...turnRect(turn, picture, o) };
	}
}

/** The annotations after a crop: moved along, without those that are outside now. */
export function cropped(objs: Obj[], r: Rect, measure: MeasureText): Obj[] {
	return objs.filter((o) => overlaps(boundsOf(o, measure), r)).map((o) => moved(o, -r.x, -r.y));
}

/** Control points. `slack`: distance from the annotation for the kinds that have no visible edge. */
export function handlesOf(o: Obj, slack: number, measure: MeasureText): Handle[] {
	if (o.kind === "arrow") {
		return [
			{ id: "p1", x: o.x1, y: o.y1 },
			{ id: "p2", x: o.x2, y: o.y2 },
		];
	}
	const r = boundsOf(o, measure);
	const pad = o.kind === "rect" || o.kind === "ellipse" || o.kind === "mosaic" ? 0 : slack;
	const [L, T, R, B] = [r.x - pad, r.y - pad, r.x + r.w + pad, r.y + r.h + pad];
	if (o.kind === "text" || o.kind === "step") return [{ id: "se", x: R, y: B }];
	const corners: Handle[] = [
		{ id: "nw", x: L, y: T },
		{ id: "ne", x: R, y: T },
		{ id: "se", x: R, y: B },
		{ id: "sw", x: L, y: B },
	];
	if (isStroke(o)) return corners;
	return [...corners, { id: "n", x: (L + R) / 2, y: T }, { id: "e", x: R, y: (T + B) / 2 }, { id: "s", x: (L + R) / 2, y: B }, { id: "w", x: L, y: (T + B) / 2 }];
}

/** An annotation resized by dragging one of its control points by (dx, dy). */
export function resized(o: Obj, handle: string, dx: number, dy: number, keepRatio: boolean, measure: MeasureText): Obj {
	switch (o.kind) {
		case "arrow": {
			const fixed = handle === "p1" ? { x: o.x2, y: o.y2 } : { x: o.x1, y: o.y1 };
			let p = handle === "p1" ? { x: o.x1 + dx, y: o.y1 + dy } : { x: o.x2 + dx, y: o.y2 + dy };
			if (keepRatio) p = snapAngle(fixed.x, fixed.y, p.x, p.y);
			return handle === "p1" ? { ...o, x1: p.x, y1: p.y } : { ...o, x2: p.x, y2: p.y };
		}
		case "text": {
			const b = boundsOf(o, measure);
			return { ...o, size: clamp(Math.round(o.size * clamp((b.w + dx) / Math.max(1, b.w), 0.1, 20)), 6, 2000) };
		}
		case "step":
			return { ...o, size: clamp(Math.round(o.size * clamp((o.size * 2 + dx + dy) / Math.max(1, o.size * 2), 0.1, 20)), 4, 2000) };
		case "pen":
		case "mosaicPen": {
			const b = boundsOf(o, measure);
			const west = handle.includes("w");
			const north = handle.includes("n");
			const ax = west ? b.x + b.w : b.x;
			const ay = north ? b.y + b.h : b.y;
			let sx = Math.max(0.05, (b.w + (west ? -dx : dx)) / Math.max(1, b.w));
			let sy = Math.max(0.05, (b.h + (north ? -dy : dy)) / Math.max(1, b.h));
			if (keepRatio) sx = sy = Math.max(sx, sy);
			return { ...o, pts: o.pts.map((v, i) => (i % 2 === 0 ? ax + (v - ax) * sx : ay + (v - ay) * sy)) };
		}
		default: {
			const r = normRect(o);
			let [L, T, R, B] = [r.x, r.y, r.x + r.w, r.y + r.h];
			if (handle.includes("w")) L += dx;
			if (handle.includes("e")) R += dx;
			if (handle.includes("n")) T += dy;
			if (handle.includes("s")) B += dy;
			if (keepRatio && handle.length === 2 && r.w > 0 && r.h > 0) {
				// corner with Shift: keep the shape, measured from the opposite corner
				const k = Math.max(Math.abs(R - L) / r.w, Math.abs(B - T) / r.h);
				if (handle.includes("w")) L = R - r.w * k;
				else R = L + r.w * k;
				if (handle.includes("n")) T = B - r.h * k;
				else B = T + r.h * k;
			}
			const n = normRect({ x: L, y: T, w: R - L, h: B - T });
			return { ...o, x: n.x, y: n.y, w: Math.max(2, n.w), h: Math.max(2, n.h) };
		}
	}
}

/** Is the point on this annotation, give or take `tol`? */
export function isHit(o: Obj, { x, y }: Pt, tol: number, measure: MeasureText): boolean {
	if (o.kind === "arrow") return distToSegment(x, y, o.x1, o.y1, o.x2, o.y2) <= Math.max(tol, o.width);
	if (o.kind === "step") return Math.hypot(x - o.x, y - o.y) <= o.size + tol;
	if (isStroke(o)) {
		const p = o.pts;
		const reach = Math.max(tol, o.width / 2);
		if (p.length === 2) return Math.hypot(x - p[0], y - p[1]) <= reach;
		for (let k = 0; k + 3 < p.length; k += 2) if (distToSegment(x, y, p[k], p[k + 1], p[k + 2], p[k + 3]) <= reach) return true;
		return false;
	}
	const r = boundsOf(o, measure);
	return x >= r.x - tol && x <= r.x + r.w + tol && y >= r.y - tol && y <= r.y + r.h + tol;
}
