// The image editor: what is saved, undo, memory, not losing work.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startLab } from "./lab.mjs";

let L;
let p;
before(async () => {
	L = await startLab();
	p = L.page;
	// every canvas and bitmap that is still in memory, in megabytes
	await L.ev(() => {
		const all = [];
		const { createElement } = Document.prototype;
		Document.prototype.createElement = function (tag, ...rest) {
			const el = createElement.call(this, tag, ...rest);
			if (String(tag).toLowerCase() === "canvas") all.push(new WeakRef(el));
			return el;
		};
		const { createImageBitmap } = window;
		window.createImageBitmap = async (...args) => {
			const bitmap = await createImageBitmap(...args);
			all.push(new WeakRef(bitmap));
			return bitmap;
		};
		window.pixelsMB = () => Math.round(all.reduce((sum, ref) => sum + (ref.deref()?.width ?? 0) * (ref.deref()?.height ?? 0) * 4, 0) / 2 ** 20);
		/** An encoded image as plain pixels, turned by quarter turns. */
		window.pixels = async (data, turns = 0) => {
			const bitmap = await createImageBitmap(new Blob([data]));
			const flat = turns % 2 === 0;
			const c = new OffscreenCanvas(flat ? bitmap.width : bitmap.height, flat ? bitmap.height : bitmap.width);
			const g = c.getContext("2d", { willReadFrequently: true });
			g.translate(c.width / 2, c.height / 2);
			g.rotate((turns * Math.PI) / 2);
			g.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
			return g.getImageData(0, 0, c.width, c.height);
		};
		/** Share of pixels that differ visibly, or -1 for another size. */
		window.differ = (a, b) => {
			if (a.width !== b.width || a.height !== b.height) return -1;
			let n = 0;
			for (let i = 0; i < a.data.length; i += 4) if (Math.max(...[0, 1, 2, 3].map((k) => Math.abs(a.data[i + k] - b.data[i + k]))) > 24) n++;
			return n / (a.data.length / 4);
		};
	});
});
after(() => L?.close());

const ok = () => assert.deepEqual(L.errors, []);
const key = (...keys) => keys.reduce((job, k) => job.then(() => p.keyboard.press(k)), Promise.resolve());
const click = (label) => p.click(`.nis-editor-modal button[aria-label="${label}"]`);
const isOpen = () => L.ev(() => !!lab.modal);
const scene = () => L.ev(() => lab.modal.scene);

async function edit(link = "![[a_600x400.png|center|cap|300]]", { files = ["a_600x400.png"], ...opts } = {}) {
	await L.start(link, { files, ...opts });
	await L.settle(300);
	await L.hover(0);
	await L.tool("Edit image");
	await p.waitForSelector(".nis-ed-canvas");
	await L.settle(250);
}
/** Drag over the picture, in pixels of the picture. */
async function drag(...points) {
	const [[x, y], ...rest] = await L.ev((pts) => {
		const { view, canvas } = lab.modal;
		const r = canvas.getBoundingClientRect();
		return pts.map(([x, y]) => [r.x + view.x + x * view.scale, r.y + view.y + y * view.scale]);
	}, points);
	await p.mouse.move(x, y);
	await p.mouse.down();
	for (const to of rest) await p.mouse.move(...to, { steps: 5 });
	await p.mouse.up();
	await L.settle(40);
}
async function save() {
	await key("Control+s");
	await L.settle(700);
	const made = await L.ev(() => lab.app.vault.log.filter((l) => l.startsWith("create ")).map((l) => l.slice(7)));
	return made[made.length - 1];
}
/** Some of everything that has the same shape on its side. */
async function annotate() {
	await key("a");
	await drag([60, 60], [200, 140]);
	await key("r");
	await drag([240, 60], [380, 160]);
	await key("o");
	await drag([420, 60], [560, 160]);
	await key("p");
	await drag([60, 220], [160, 300], [220, 220]);
	await key("h");
	await drag([300, 300], [500, 300]);
}

test("the result is a new file, and the link points at it with everything else kept", async () => {
	await edit("x ![[pics/a_600x400.png|wrap-left|cap|300]] y", { files: ["pics/a_600x400.png"] });
	await annotate();
	const made = await save();
	assert.equal(await isOpen(), false);
	assert.match(made, /^pics\/a_600x400-edit-\w+\.png$/);
	assert.equal(await L.text(), `x ![[${made}|wrap-left|cap|300]] y`);
	assert.deepEqual(await L.ev(async (f) => [(await pixels(lab.disk(f))).width, lab.disk("pics/a_600x400.png").byteLength], made), [600, 8]);
	ok();
});

test("turning and mirroring move the annotations with the picture, pixel for pixel", async () => {
	await edit();
	await annotate();
	await L.ev((made) => (window.plain = lab.disk(made)), await save());
	const cases = [
		[["Rotate right"], 1],
		[["Rotate left"], 3],
		[["Rotate right", "Rotate right"], 2],
		[["Flip horizontally", "Rotate right", "Flip horizontally"], 3],
	];
	for (const [steps, turns] of cases) {
		await edit();
		await annotate();
		for (const step of steps) await click(step);
		const d = await L.ev(async ([made, turns]) => differ(await pixels(lab.disk(made)), await pixels(plain, turns)), [await save(), turns]);
		assert.ok(d >= 0 && d < 0.002, `${steps}: ${d}`);
	}
	ok();
});

test("a crop keeps what is inside, annotations stay editable, and undo brings all of it back", async () => {
	await edit();
	await key("r");
	await drag([240, 60], [380, 160]);
	const drawn = await scene();
	await key("c");
	await drag([200, 40], [500, 240]);
	await key("Enter");
	await L.settle();
	let now = await scene();
	assert.ok(Math.abs(now.frame.crop.w - 300) <= 2 && Math.abs(now.frame.crop.h - 200) <= 2, JSON.stringify(now.frame));
	assert.ok(Math.abs(now.objs[0].x - 40) <= 2 && Math.abs(now.objs[0].y - 20) <= 2, JSON.stringify(now.objs));
	// move the box in the cropped picture
	await key("v");
	await drag([40, 60], [60, 80]);
	now = await scene();
	assert.ok(Math.abs(now.objs[0].x - 60) <= 2, JSON.stringify(now.objs));
	await click("Rotate right");
	await key("Control+z", "Control+z", "Control+z");
	assert.deepEqual(await scene(), drawn);
	await key("Control+Shift+z", "Control+Shift+z", "Control+Shift+z");
	const made = await save();
	assert.deepEqual(await L.ev(async (f) => [(await pixels(lab.disk(f))).width, (await pixels(lab.disk(f))).height].map((n) => Math.round(n / 10) * 10), made), [200, 300]);
	ok();
});

test("saving finishes what is half done: an adjusted crop box, a text being typed", async () => {
	await edit();
	await key("c");
	await drag([100, 100], [400, 300]);
	const made = await save();
	assert.deepEqual(await L.ev(async (f) => [(await pixels(lab.disk(f))).width, (await pixels(lab.disk(f))).height].map((n) => Math.round(n / 10) * 10), made), [300, 200]);
	await edit();
	await key("t");
	await drag([100, 100]);
	await p.keyboard.type("Hi");
	assert.ok(await save());
	assert.equal(await isOpen(), false);
	ok();
});

test("text: typed, changed with a double click, kept upright when the picture is turned", async () => {
	await edit();
	await key("t");
	await drag([100, 100]);
	await p.keyboard.type("Hi c");
	assert.equal(await L.ev(() => lab.modal.tool), "text"); // letters go into the text, not to the shortcuts
	await key("Shift+Enter");
	await p.keyboard.type("you");
	await key("Enter");
	await click("Rotate right");
	let [text] = (await scene()).objs;
	assert.equal(text.text, "Hi c\nyou");
	await key("v");
	const at = await L.ev(() => {
		const { view, canvas, scene } = lab.modal;
		const r = canvas.getBoundingClientRect();
		return [r.x + view.x + (scene.objs[0].x + 20) * view.scale, r.y + view.y + (scene.objs[0].y + 10) * view.scale];
	});
	await p.mouse.dblclick(...at);
	await p.keyboard.type("!");
	await key("Enter");
	[text] = (await scene()).objs;
	assert.match(text.text, /!/);
	ok();
});

test("a mosaic hides what is under it, and is the same on screen and in the file", async () => {
	await edit();
	await key("m");
	await drag([100, 100], [300, 260]);
	const [mosaic] = (await scene()).objs;
	assert.equal(mosaic.kind, "mosaic");
	const made = await save();
	const { cells, colors } = await L.ev(async ([f, m]) => {
		const a = await pixels(lab.disk(f));
		const at = (x, y) => a.data.slice((y * a.width + x) * 4, (y * a.width + x) * 4 + 3).join();
		const seen = new Set();
		let same = 0;
		let all = 0;
		for (let y = Math.ceil(m.y) + 1; y < m.y + m.h - 2; y++)
			for (let x = Math.ceil(m.x) + 1; x < m.x + m.w - 2; x++) {
				seen.add(at(x, y));
				all++;
				if (at(x, y) === at(x + 1, y)) same++;
			}
		return { cells: same / all, colors: seen.size };
	}, [made, mosaic]);
	assert.ok(cells > 0.8, `flat cells: ${cells}`); // cells of one color
	assert.ok(colors > 2, "colors are averaged, not just the two of the pattern");
	ok();
});

test("a mosaic hides what a see-through picture shows, right up to the edge", async () => {
	// black stripes on nothing, 203 × 151: no multiple of any cell size
	const [transparent, opaque] = await L.ev(async () => {
		const draw = async (paper) => {
			const c = new OffscreenCanvas(203, 151);
			const g = c.getContext("2d");
			g.fillStyle = "#fff";
			if (paper) g.fillRect(0, 0, 203, 151);
			g.fillStyle = "#000";
			for (let x = 0; x < 203; x += 4) g.fillRect(x, 0, 2, 151);
			return Array.from(new Uint8Array(await (await c.convertToBlob()).arrayBuffer()));
		};
		return [await draw(false), await draw(true)];
	});
	for (const [body, alpha] of [[transparent, [100, 200]], [opaque, [255, 255]]]) {
		await L.start("![|200](https://img.test/stripes.png)");
		L.answer(/stripes/, () => ({ contentType: "image/png", body: Buffer.from(body) }));
		L.answer(/36677/, () => ({ contentType: "application/json", body: '{"success":true,"result":["https://img.test/new_203x151.png"]}' }));
		await L.hover(0);
		await L.tool("Edit image");
		await p.waitForSelector(".nis-ed-canvas");
		await L.settle();
		await key("m");
		await drag([-20, -20], [260, 200]);
		const data = await L.ev(async () => {
			const c = lab.modal.painter.render(lab.modal.scene);
			return Array.from(c.getContext("2d").getImageData(0, 0, c.width, c.height).data);
		});
		const darkest = Math.max(...data.filter((_, i) => i % 4 === 0).map((red, i) => (255 - red) * (data[i * 4 + 3] / 255)));
		const alphas = data.filter((_, i) => i % 4 === 3);
		assert.ok(darkest < 200, `a stripe is still visible: ${darkest}`);
		assert.ok(Math.min(...alphas) >= alpha[0] && Math.max(...alphas) <= alpha[1], `${Math.min(...alphas)}–${Math.max(...alphas)}`);
		await L.ev(() => lab.modal.close());
	}
	ok();
});

test("memory: one copy of the picture whatever is done, and none after closing", async () => {
	await edit("![[big_4000x3000.png]]", { files: ["big_4000x3000.png"] });
	const mb = () => L.ev(() => pixelsMB());
	const open = await mb();
	assert.ok(open < 80, `open: ${open} MB`); // the picture itself is 46 MB
	await key("m", "m");
	for (let i = 0; i < 4; i++) await drag([800, 600 + i * 300], [2800, 700 + i * 300]);
	for (let i = 0; i < 8; i++) await click("Rotate right");
	const used = await mb();
	assert.ok(used < open + 15, `after strokes and rotations: ${used} MB, was ${open} MB`);
	await key("Escape", "Escape", "Escape"); // the selection, the question, the editor
	await L.settle();
	assert.equal(await isOpen(), false);
	assert.equal(await mb(), 0);
	// saving, too, leaves nothing
	await edit("![[big_4000x3000.png]]", { files: ["big_4000x3000.png"] });
	await key("a");
	await drag([800, 600], [2800, 900]);
	await key("Control+s");
	await p.waitForFunction(() => !lab.modal, null, { timeout: 15000 });
	assert.equal(await mb(), 0);
	ok();
});

test("work is not lost to a stray key or click", async () => {
	await edit();
	await key("Escape"); // nothing done yet: closes at once
	assert.equal(await isOpen(), false);
	await edit();
	await key("a");
	await drag([60, 60], [200, 140]);
	await key("Escape"); // lets go of the selection
	await key("Escape"); // asks
	assert.equal(await isOpen(), true);
	await p.mouse.click(5, 400); // beside the dialog: the second time counts
	assert.equal(await isOpen(), false);
	await edit();
	await key("a");
	await drag([60, 60], [200, 140]);
	await p.mouse.click(5, 400);
	assert.equal(await isOpen(), true);
	ok();
});

test("arrow keys: a run of presses is one undo step", async () => {
	await edit();
	await key("r");
	await drag([100, 100], [200, 200]);
	const [before] = (await scene()).objs;
	await key("ArrowRight", "ArrowRight", "ArrowDown", "Shift+ArrowDown");
	const [after] = (await scene()).objs;
	assert.ok(after.x > before.x + 1 && after.y > before.y + 10, JSON.stringify([before, after]));
	await key("Control+z");
	assert.deepEqual((await scene()).objs, [before]);
	ok();
});

test("a picture beyond what a browser can draw is loaded smaller, and that is said", async () => {
	await L.start("![[wide_20000x100.png]]", { files: ["wide_20000x100.png"] });
	await L.ev(() => lab.plugin.pictures.editImage(document.querySelector(".cm-content img:not(.cm-widgetBuffer)")));
	assert.match(await p.textContent(".nis-ed-status"), /16000 × 80/);
	ok();
});

test("a photo taken with the camera on its side is edited the way it is seen", async () => {
	await L.start("![|200](https://img.test/photo_90x60.jpg)");
	// the same JPEG with a note that it has to be turned by 90°
	const turned = await L.ev(async () => {
		const plain = new Uint8Array(await (await fetch("https://img.test/x_90x60.jpg")).arrayBuffer());
		const exif = [0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0];
		return [0xff, 0xd8, ...exif, ...plain.slice(2)];
	});
	L.answer(/photo_90x60/, () => ({ contentType: "image/jpeg", body: Buffer.from(turned) }));
	await L.hover(0);
	await L.tool("Edit image");
	await p.waitForSelector(".nis-ed-canvas");
	assert.deepEqual(await L.ev(() => [lab.modal.size.w, lab.modal.size.h]), [60, 90]);
	ok();
});

test("an SVG can be edited", async () => {
	await L.start("![|200](https://img.test/d.svg)");
	L.answer(/d\.svg/, () => ({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><circle r="30" cx="60" cy="40"/></svg>' }));
	await L.ev(() => document.querySelector(".cm-content img:not(.cm-widgetBuffer)").setAttribute("src", "https://img.test/d.svg?1"));
	await L.settle(300);
	await L.hover(0);
	await L.tool("Edit image");
	await p.waitForSelector(".nis-ed-canvas");
	assert.deepEqual(await L.ev(() => [lab.modal.size.w, lab.modal.size.h]), [120, 80]);
	ok();
});

test("on a phone: two fingers zoom, and don't leave a stroke", async () => {
	const M = await startLab({ mobile: true });
	try {
		await M.start("![[a_600x400.png]]", { files: ["a_600x400.png"] });
		await M.settle(300);
		await M.ev(() => lab.plugin.pictures.editImage(document.querySelector(".cm-content img:not(.cm-widgetBuffer)")));
		await M.page.waitForSelector(".nis-ed-canvas");
		await M.settle(300);
		const touch = await M.context.newCDPSession(M.page);
		const b = await M.page.locator(".nis-ed-canvas").boundingBox();
		const at = (dx, id) => ({ x: b.x + b.width / 2 + dx, y: b.y + b.height / 2, id });
		const send = (type, touchPoints) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
		const scale = await M.ev(() => lab.modal.view.scale);
		await send("touchStart", [at(-30, 1)]);
		await send("touchMove", [at(-25, 1)]);
		await send("touchStart", [at(-25, 1), at(30, 2)]);
		for (let d = 30; d <= 110; d += 10) await send("touchMove", [at(-d, 1), at(d, 2)]);
		await send("touchEnd", []);
		await M.settle();
		assert.ok((await M.ev(() => lab.modal.view.scale)) > scale * 2.5);
		assert.equal(await M.ev(() => lab.modal.scene.objs.length), 0);
		assert.deepEqual(M.errors, []);
	} finally {
		await M.close();
	}
});
