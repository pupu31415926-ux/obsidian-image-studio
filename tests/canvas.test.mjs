// The image editor's geometry: turning, cropping, zooming, undo.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dice, load } from "./load.mjs";

const { boxFrom, boxOfRatio, cropFrame, dragBox, fitView, frameMatrix, keepInView, sameFrame, sourceRect, turnFrame, turnPoint, wholeFrame, zoomView } = await load("src/canvas/geometry.ts");
const { boundsOf, cropped, moved, resized, turned } = await load("src/canvas/objects.ts");
const { History } = await load("src/canvas/history.ts");

const source = { w: 640, h: 401 };
const measure = (text, size) => ({ w: text.length * size * 0.6, h: size * 1.25 });
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-6, `${what ?? ""} ${a} ≠ ${b}`);
const TURNS = ["cw", "ccw", "flip"];

test("four quarter turns, or a turn there and back, change nothing", () => {
	const start = cropFrame(wholeFrame(source), { x: 30, y: 40, w: 200, h: 100 });
	const go = (...turns) => turns.reduce((f, t) => turnFrame(t, f, source), start);
	assert.ok(sameFrame(go("cw", "cw", "cw", "cw"), start));
	assert.ok(sameFrame(go("cw", "ccw"), start));
	assert.ok(sameFrame(go("flip", "flip"), start));
	assert.ok(sameFrame(go("flip", "cw", "flip"), go("ccw")));
	assert.ok(!sameFrame(go("cw"), start));
});

test("a point stays on the same spot of the picture through any turns and crops", () => {
	const r = dice(5);
	for (let n = 0; n < 500; n++) {
		let frame = wholeFrame(source);
		let p = { x: r(640), y: r(401) };
		const spot = { ...p };
		for (let i = 0; i < 6; i++) {
			if (r(3)) {
				const t = TURNS[r(3)];
				p = turnPoint(t, frame.crop, p);
				frame = turnFrame(t, frame, source);
			} else {
				const { w, h } = frame.crop;
				const x = r(Math.max(1, Math.floor(w / 3)));
				const y = r(Math.max(1, Math.floor(h / 3)));
				const { crop } = frame;
				frame = cropFrame(frame, { x, y, w: Math.max(1, w - x - r(20)), h: Math.max(1, h - y - r(20)) });
				p = { x: p.x - (frame.crop.x - crop.x), y: p.y - (frame.crop.y - crop.y) };
			}
		}
		// the matrix takes a point of the source to where the picture shows it
		const [a, b, c, d, e, f] = frameMatrix(frame, source);
		near(a * spot.x + c * spot.y + e, p.x, "x");
		near(b * spot.x + d * spot.y + f, p.y, "y");
		const part = sourceRect(frame, source);
		assert.ok(part.x >= -1e-9 && part.y >= -1e-9 && part.x + part.w <= source.w + 1e-9 && part.y + part.h <= source.h + 1e-9);
	}
});

test("annotations keep their place and size when the picture is turned", () => {
	const objs = [
		{ kind: "arrow", x1: 10, y1: 20, x2: 110, y2: 60, color: "", width: 3 },
		{ kind: "rect", x: 50, y: 60, w: 80, h: 40, color: "", width: 3 },
		{ kind: "pen", pts: [1, 2, 30, 40, 50, 6], color: "", width: 3, highlight: false },
		{ kind: "mosaic", x: 5, y: 6, w: 70, h: 80, cell: 8 },
		{ kind: "step", x: 200, y: 100, n: 1, color: "", size: 11 },
		{ kind: "text", x: 300, y: 200, text: "Hello", color: "", size: 16, bg: false },
	];
	for (const o of objs) {
		let now = o;
		let size = source;
		for (let i = 0; i < 4; i++) {
			const before = boundsOf(now, measure);
			now = turned(now, "cw", size, measure);
			const after = boundsOf(now, measure);
			const middle = turnPoint("cw", size, { x: before.x + before.w / 2, y: before.y + before.h / 2 });
			near(after.x + after.w / 2, middle.x, o.kind);
			near(after.y + after.h / 2, middle.y, o.kind);
			size = { w: size.h, h: size.w };
		}
		const [a, b] = [boundsOf(now, measure), boundsOf(o, measure)];
		for (const k of ["x", "y", "w", "h"]) near(a[k], b[k], `${o.kind} after a full turn`);
	}
	assert.equal(cropped(objs, { x: 180, y: 80, w: 60, h: 60 }, measure).length, 1); // the others are cut off entirely
});

test("moving and resizing", () => {
	const box = { kind: "rect", x: 50, y: 60, w: 80, h: 40, color: "", width: 3 };
	assert.deepEqual(moved(box, 5, -5), { ...box, x: 55, y: 55 });
	const wide = boundsOf(resized(box, "se", 20, 10, false, measure), measure);
	assert.deepEqual([wide.x, wide.y], [boundsOf(box, measure).x, boundsOf(box, measure).y]);
	const same = resized(box, "se", 80, 0, true, measure);
	near(same.w / same.h, 2, "proportions");
});

test("the crop box stays in the picture and keeps its proportions", () => {
	const r = dice(9);
	const at = () => ({ x: r(900) - 130, y: r(600) - 100 });
	for (let n = 0; n < 3000; n++) {
		const ratio = [null, 1, 4 / 3, 16 / 9, 0.3][r(5)];
		const x = r(300);
		const y = r(200);
		let box = { x, y, w: 40 + r(300), h: 40 + r(150) };
		if (ratio) box = boxOfRatio(box, ratio, source);
		const handle = ["nw", "ne", "sw", "se", "move", "new", "n", "s", "e", "w"][r(ratio ? 6 : 10)];
		const start = handle === "new" ? { x: r(641), y: r(402) } : at();
		const next = dragBox(handle, box, start, at(), source, ratio, 24);
		const what = JSON.stringify({ handle, ratio, box, next });
		assert.ok(next.x >= -1e-6 && next.y >= -1e-6 && next.x + next.w <= source.w + 1e-6 && next.y + next.h <= source.h + 1e-6, what);
		if (handle === "new" && next.w === 0 && next.h === 0) continue; // drawn from the edge outwards
		assert.ok(next.w > 0 && next.h > 0, what);
		if (ratio) assert.ok(Math.abs(next.w / next.h - ratio) < 0.01, what);
		if (handle === "move") near(next.w, box.w);
	}
	assert.deepEqual(boxFrom({ x: 640, y: 9 }, { x: 700, y: 50 }, source, 1, 1), { x: 640, y: 9, w: 0, h: 0 });
	assert.ok(boxFrom({ x: 0, y: 0 }, { x: 100, y: 10 }, source, 1, 24).w >= 24);
});

test("zooming keeps the point under the pointer; the picture can't be lost", () => {
	const stage = { w: 800, h: 600 };
	const fit = fitView(stage, source, 24);
	assert.ok(fit.scale * source.w <= 800 - 48 + 1e-6);
	const at = { x: 300, y: 200 };
	const zoomed = zoomView(fit, fit.scale * 3, at);
	near((at.x - fit.x) / fit.scale, (at.x - zoomed.x) / zoomed.scale);
	near((at.y - fit.y) / fit.scale, (at.y - zoomed.y) / zoomed.scale);
	const gone = keepInView({ scale: 1, x: 99999, y: -99999 }, stage, source);
	assert.ok(gone.x < stage.w && gone.y + source.h > 0);
});

test("undo and redo", () => {
	const h = new History(0);
	assert.equal(h.undo(), false);
	h.push(1);
	h.push(2);
	h.undo();
	assert.deepEqual([h.current, h.canUndo, h.canRedo], [1, true, true]);
	h.push(3); // a new way from here
	assert.deepEqual([h.current, h.canRedo], [3, false]);
	h.replace(4);
	h.undo();
	assert.equal(h.current, 1);
	for (let i = 0; i < 1000; i++) h.push(i);
	let steps = 0;
	while (h.undo()) steps++;
	assert.ok(steps >= 100 && steps <= 200, `${steps} steps kept`);
});
