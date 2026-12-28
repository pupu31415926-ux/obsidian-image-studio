// Servers that are slow, down or odd: downloads, uploads through PicGo, the link check.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { png, startLab } from "./lab.mjs";

let L;
let p;
before(async () => {
	L = await startLab();
	p = L.page;
	await L.ev(() => {
		// what the clipboard was given
		window.copied = [];
		navigator.clipboard.writeText = async (text) => void copied.push(text);
		// waiting for a server takes minutes: let long timers run 100 times faster
		const { setTimeout } = window;
		window.setTimeout = (f, ms, ...rest) => setTimeout(f, ms >= 10_000 && ms <= 120_000 ? ms / 100 : ms, ...rest);
	});
});
after(() => L?.close());

const URL_ = "https://img.test/pic_600x400.png";
const LINK = `![cap|right|300](${URL_})`;
const errorsBut = (expected) => assert.deepEqual(L.errors.filter((e) => !expected?.test(e)), []);
const image = { contentType: "image/png", body: png(600, 400) };
const json = (value) => ({ contentType: "application/json", body: JSON.stringify(value) });
const asked = (what) => L.requests.filter((r) => what.test(r));

/** Open the editor for an online picture and draw something. */
async function edit(text = LINK) {
	await L.start(text);
	await L.settle(300);
	await L.hover(0);
	await L.tool("Edit image");
	await p.waitForSelector(".nis-ed-canvas");
	await L.settle();
	await p.keyboard.press("r");
	const b = await p.locator(".nis-ed-canvas").boundingBox();
	await p.mouse.move(b.x + b.width / 2 - 80, b.y + b.height / 2 - 60);
	await p.mouse.down();
	await p.mouse.move(b.x + b.width / 2 + 80, b.y + b.height / 2 + 60, { steps: 4 });
	await p.mouse.up();
}
const save = () => p.click(".nis-ed-actions .mod-cta");
const status = () => p.textContent(".nis-ed-status");
const isOpen = () => L.ev(() => !!lab.modal);

test("upload: PicGo gets the file, the link gets the new address, no temporary file stays", async () => {
	await edit();
	let sent;
	L.answer(/36677\/upload/, (request) => {
		sent = JSON.parse(request.postData());
		return json({ success: true, result: ["https://cdn.test/new_600x400.png"] });
	});
	await save();
	await L.settle(600);
	assert.equal(await isOpen(), false);
	assert.equal(await L.text(), "![cap|right|300](https://cdn.test/new_600x400.png)");
	assert.equal(sent.list.length, 1);
	assert.match(sent.list[0], /upload-tmp\/pic_600x400-edit-\w+\.png$/);
	assert.deepEqual(await L.ev(() => [...lab.app.vault.disk.keys()]), ["note.md"]);
	errorsBut();
});

test("upload fails: what went wrong is said, the work is kept, and it can go into the vault", async (t) => {
	const cases = [
		["PicGo isn't running", () => "abort", /reach the PicGo server/],
		["PicGo doesn't answer", () => "hang", /in time/],
		["the image host refuses", () => json({ success: false, message: "Token expired" }), /Token expired/],
		["the answer has no address", () => json({ success: true, result: [] }), /Upload failed/],
		["the answer is a web page", () => ({ status: 502, contentType: "text/html", body: "<html>" }), /502/],
	];
	for (const [name, reply, message] of cases) {
		await t.test(name, async () => {
			await edit();
			L.answer(/36677/, reply);
			await save();
			await p.waitForSelector(".nis-ed-instead:not(.nis-hidden)", { timeout: 5000 });
			assert.match(await status(), message);
			assert.equal(await L.text(), LINK);
			assert.equal(asked(/POST .*36677/).length, 1); // never sent twice by itself
			await p.click(".nis-ed-instead");
			await L.settle(500);
			assert.equal(await isOpen(), false);
			assert.match(await L.text(), /^!\[cap\|right\|300\]\(pic_600x400-edit-\w+\.png\)$/);
			assert.ok(await L.ev(() => lab.app.vault.log.some((l) => /^create attachments\/pic_600x400-edit-\w+\.png$/.test(l))));
			errorsBut();
		});
	}
});

test("the note changes while the picture is uploaded", async (t) => {
	const start = async () => {
		await edit(`first\n\n${LINK}`);
		let answer;
		L.answer(/36677/, () => new Promise((done) => (answer = () => done(json({ success: true, result: ["https://cdn.test/new_1x1.png"] })))));
		await save();
		await L.settle(300);
		return () => {
			answer();
			return L.settle(400);
		};
	};
	await t.test("typing above and a new caption: both are kept", async () => {
		const finish = await start();
		await L.ev((link) => {
			const { editor } = lab.view();
			editor.replaceRange("more\n", { line: 0, ch: 0 });
			editor.replaceRange(link.replace("cap", "better"), { line: 3, ch: 0 }, { line: 3, ch: 999 });
		}, LINK);
		await finish();
		assert.equal(await L.text(), "more\nfirst\n\n![better|right|300](https://cdn.test/new_1x1.png)");
	});
	await t.test("the link is deleted: the address isn't lost", async () => {
		const finish = await start();
		await L.ev(() => lab.view().editor.replaceRange("", { line: 2, ch: 0 }, { line: 2, ch: 999 }));
		await finish();
		assert.equal(await L.text(), "first\n\n");
		assert.equal((await L.ev(() => copied)).pop(), "https://cdn.test/new_1x1.png");
		assert.match((await L.notices()).join(), /clipboard/);
	});
	await t.test("the editor is closed: the note stays as it is", async () => {
		const finish = await start();
		await p.keyboard.press("Escape");
		assert.equal(await isOpen(), true); // asks first
		await p.keyboard.press("Escape");
		assert.equal(await isOpen(), false);
		await finish();
		assert.equal(await L.text(), `first\n\n${LINK}`);
	});
	errorsBut();
});

test("download: short failures are tried again, lasting ones are explained", async (t) => {
	const open = async (reply) => {
		await L.start(LINK);
		await L.settle(300);
		L.answer(/pic_600x400/, reply);
		await L.hover(0);
		await L.tool("Edit image");
	};
	await t.test("busy twice, then fine", async () => {
		await open((_r, n) => (n < 3 ? { status: 503 } : image));
		await p.waitForSelector(".nis-ed-canvas", { timeout: 5000 });
		errorsBut();
	});
	for (const [name, reply, message, tries] of [
		["never answers", () => "hang", /in time/, 1],
		["no connection", () => "abort", /connect/, 3],
		["a login page", () => ({ contentType: "text/html", body: "<!DOCTYPE html><html>" }), /image/i, 1],
		["gone", () => ({ status: 404 }), /404/, 1],
	]) {
		await t.test(name, async () => {
			await open(reply);
			await p.waitForFunction(() => lab.notices.length > 1, null, { timeout: 6000 });
			const [loading, failed] = await L.ev(() => lab.notices);
			assert.equal(loading.hidden, true);
			assert.match(failed.text, message);
			assert.equal(asked(/GET .*pic_600x400/).length - 1, tries); // (the first is the page's own)
			assert.equal(await isOpen(), false);
			errorsBut(/could not load/);
		});
	}
});

test("the link check: asks once per picture, not too much at a time, and is fair to odd servers", async () => {
	const many = Array.from({ length: 12 }, (_, i) => `![](https://busy.test/${i}_10x10.png)`).join("\n");
	const text = `![](https://img.test/ok_10x10.png)\n![](https://img.test/ok_10x10.png)\n![](https://img.test/broken_a.png)\n![](https://no-head.test/b_10x10.png)\n![](https://slow.test/c_10x10.png)\n![](https://img.test/page_10x10.png)\n![](https://github.com/o/r/blob/main/x.png)\n![[missing.png]]\n${many}`;
	await L.start([{ text: "" }]);
	await L.ev((t) => lab.view().cm.dispatch({ changes: { from: 0, insert: t } }), text);
	await L.settle(600);
	L.requests.length = 0;
	let now = 0;
	let most = 0;
	L.answer(/busy\.test/, async () => {
		most = Math.max(most, ++now);
		await new Promise((done) => setTimeout(done, 30));
		now--;
		return image;
	});
	L.answer(/no-head/, (r) => (r.method() === "HEAD" ? { status: 405 } : { status: 206, ...image }));
	L.answer(/slow\.test/, () => ({ status: 429 }));
	L.answer(/page_/, () => ({ contentType: "text/html", body: "<html>" }));
	await L.command("check-image-links");
	await p.waitForSelector(".nis-check-row", { timeout: 15000 });
	const rows = await L.ev(() => Array.from(document.querySelectorAll(".nis-check-row"), (r) => [r.querySelector(".nis-check-line").textContent, r.querySelector(".nis-check-reason").textContent]));
	assert.deepEqual(rows.map(([line]) => Number(/\d+/.exec(line)[0])), [3, 6, 7, 8], JSON.stringify(rows));
	assert.equal(asked(/ok_10x10/).length, 1);
	assert.ok(most <= 3, `${most} at a time`);
	errorsBut();
});

test("files left over from a crash are removed at the next start, but only the plugin's own old ones", async () => {
	const dir = ".obsidian/plugins/image-studio/upload-tmp";
	await L.ev((dir) => (lab.mtimes = { [`${dir}/old.png`]: Date.now() - 86_400_000 }), dir);
	await L.start("x", { leftovers: [`${dir}/old.png`, `${dir}/new.png`] });
	await L.settle();
	assert.deepEqual(await L.ev(() => [...lab.app.vault.disk.keys()]), ["note.md", `${dir}/new.png`]);
	errorsBut();
});

test("on a phone there is no PicGo: the picture goes into the vault", async () => {
	const M = await startLab({ mobile: true });
	try {
		await M.start(LINK);
		await M.settle(300);
		await M.ev(() => lab.plugin.pictures.editImage(document.querySelector(".cm-content img:not(.cm-widgetBuffer)")));
		await M.page.waitForSelector(".nis-ed-canvas");
		await M.settle();
		await M.page.click('button[aria-label="Rotate right"]');
		await M.page.click(".nis-ed-actions .mod-cta");
		await M.page.waitForSelector(".nis-ed-instead:not(.nis-hidden)", { timeout: 3000 });
		assert.match(await M.page.textContent(".nis-ed-status"), /desktop app/);
		assert.equal(M.requests.some((r) => r.startsWith("POST")), false);
		await M.page.click(".nis-ed-instead");
		await M.settle(400);
		assert.match(await M.text(), /^!\[cap\|right\|300\]\(pic_600x400-edit-\w+\.png\)$/);
		assert.deepEqual(M.errors, []);
	} finally {
		await M.close();
	}
});
