// Pictures in notes: layout, controls, finding the right link, windows, unloading.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { startLab } from "./lab.mjs";

let L;
before(async () => (L = await startLab()));
after(() => L?.close());

const A = "a_600x400.png";
const B = "b_300x200.png";
const files = [A, B];
const ok = () => assert.deepEqual(L.errors, []);
/** Count what the plugin does while something else happens on the page. */
async function activity(during) {
	await L.ev(() => {
		const { decorator } = lab.plugin;
		const own = decorator.decorate;
		const raf = window.requestAnimationFrame;
		window.count = { decorated: 0, frames: 0 };
		window.nextFrame = () => new Promise((done) => raf(done));
		decorator.decorate = function (img) {
			count.decorated++;
			return own.call(this, img);
		};
		window.requestAnimationFrame = (f) => {
			count.frames++;
			return raf(f);
		};
		window.stopCounting = () => {
			window.requestAnimationFrame = raf;
			delete decorator.decorate;
			return count;
		};
	});
	await L.ev(during);
	return L.ev(() => stopCounting());
}

test("a new picture is laid out before the first frame that shows it", async () => {
	await L.start("hello\n\nworld", { files });
	const frames = await L.ev(async () => {
		lab.view().editor.replaceRange("![[a_600x400.png|center|cap|300]]", { line: 1, ch: 0 });
		for (let i = 0; i < 60; i++) {
			await new Promise((done) => requestAnimationFrame(done));
			if (document.querySelector(".nis-align-center .nis-caption")) return i;
		}
		return -1;
	});
	assert.equal(frames, 0);
	ok();
});

test("nothing runs while the page stands still, and the rest of the app doesn't wake the plugin", async () => {
	await L.start([{ text: `![[${A}|center|cap|300]]\n\n`.repeat(20) }, { text: `![[${B}|100]]\n\n`.repeat(20), mode: "preview" }], { files });
	await L.hover(0);
	await L.settle(400);
	assert.deepEqual(await activity(() => new Promise((done) => setTimeout(done, 600))), { decorated: 0, frames: 0 });
	const noise = await activity(async () => {
		const panel = document.body.appendChild(document.createElement("div"));
		for (let i = 0; i < 50; i++) panel.append(document.createElement("span"));
		for (let i = 0; i < 10; i++) {
			for (const el of panel.children) el.classList.toggle("is-active");
			panel.append(document.createElement("i"));
			await nextFrame();
		}
		panel.remove();
	});
	assert.equal(noise.decorated, 0);
	ok();
});

test("a change is applied once: the plugin's own changes don't come back to it", async () => {
	await L.start(`![[${A}|300]]\n\n![[${B}|100]]`, { files });
	const { decorated } = await activity(async () => {
		document.querySelector("img[src*='a_600']").setAttribute("alt", "x");
		await new Promise((done) => setTimeout(done, 300));
	});
	assert.equal(decorated, 1);
	// Obsidian resetting our classes is noticed
	await L.start(`![[${A}|center|cap|300]]`, { files });
	await L.ev(() => (document.querySelector(".image-embed").className = "internal-embed image-embed media-embed"));
	await L.settle(50);
	assert.equal(await L.ev(() => document.querySelector(".image-embed").classList.contains("nis-align-center")), true);
	ok();
});

test("the controls change the link of the picture under the pointer", async (t) => {
	const cases = [
		["alone on its line", `x\n\n![[${A}|300]]`, 0, `x\n\n![[${A}|right|300]]`],
		["the second of two equal links", `![[${A}|300]]\n\n![[${A}|300]]`, 1, `![[${A}|300]]\n\n![[${A}|right|300]]`],
		["in a table", `| a | b |\n|---|---|\n| ![[${B}\\|100]] | ![[${B}\\|100]] |\n`, 1, `| a | b |\n|---|---|\n| ![[${B}\\|100]] | ![[${B}\\|right\\|100]] |\n`],
		["in a callout", `![[${B}|100]]\n\n> [!note] T\n> ![[${B}|100]]\n`, 1, `![[${B}|100]]\n\n> [!note] T\n> ![[${B}|right|100]]\n`],
	];
	for (const [name, text, n, result] of cases) {
		for (const mode of ["source", "preview"]) {
			await t.test(`${name} (${mode})`, async () => {
				await L.start([{ text, mode }], { files });
				await L.hover(n);
				await L.tool("Align right");
				await L.settle(500);
				assert.equal(await L.disk(), result);
				ok();
			});
		}
	}
	const hidden = [
		`%%![[${A}]]%% x ![[${A}]]`,
		`see <!-- ![[${A}]] --> x ![[${A}]]`,
		`\`![[${A}]]\` x ![[${A}]]`,
		`\\![[${A}]] x ![[${A}]]`,
		`---\ncover: "![[${A}]]"\n---\n![[${A}]]`,
		`\`\`\`\n![[${A}]]\n\`\`\`\n![[${A}]]`,
	];
	for (const text of hidden) {
		await t.test(`a link that isn't shown is not mistaken for it: ${JSON.stringify(text.slice(0, 24))}`, async () => {
			await L.start([{ text, mode: "preview" }], { files });
			await L.hover(0);
			await L.tool("Align right");
			const at = text.lastIndexOf("![[");
			assert.equal(await L.disk(), `${text.slice(0, at)}![[${A}|right]]`);
		});
	}
});

test("a picture in an embedded note changes the embedded note", async () => {
	const other = { path: "Other.md", text: `x\n\n![[${B}|100]]`, open: false };
	await L.start([{ text: `![[${B}|100]]\n\n![[Other]]`, mode: "preview" }, other], { files });
	await L.hover(1);
	await L.tool("Align right");
	assert.equal(await L.disk("Other.md"), `x\n\n![[${B}|right|100]]`);
	assert.equal(await L.disk(), `![[${B}|100]]\n\n![[Other]]`);
	ok();
});

test("when it can't be told which link a picture has, the note is left alone", async () => {
	await L.start([{ text: `![[${B}|100]] and ![[${B}|100]]`, mode: "preview" }], { files });
	// another plugin shows the same picture once more in this paragraph
	await L.ev(() => {
		const p = document.querySelector(".markdown-preview-sizer p");
		p.prepend(p.querySelector(".image-embed").cloneNode(true));
	});
	await L.settle();
	await L.hover(1);
	await L.tool("Align right");
	assert.equal(await L.disk(), `![[${B}|100]] and ![[${B}|100]]`);
	assert.match((await L.notices()).join(), /find/i);
	ok();
});

test("a link is found again after the note changed under an open dialog", async (t) => {
	const text = `![[${B}|100]]\n\nmiddle\n\n![[${B}|100]]`;
	const open = async (mode) => {
		await L.start([{ text, mode }], { files });
		await L.hover(1);
		await L.tool("Caption");
		await L.page.waitForSelector(".nis-caption-input");
	};
	const submit = async () => {
		await L.page.fill(".nis-caption-input", "New");
		await L.page.keyboard.press("Enter");
		await L.settle(600);
	};
	await t.test("text and an equal picture were inserted above", async () => {
		await open("source");
		await L.ev(() => lab.view().editor.replaceRange("intro\n\n![[b_300x200.png|100]]\n\n", { line: 0, ch: 0 }));
		await submit();
		assert.equal(await L.disk(), `intro\n\n![[${B}|100]]\n\n![[${B}|100]]\n\nmiddle\n\n![[${B}|New|100]]`);
	});
	await t.test("the note was changed on disk while in Reading view", async () => {
		await open("preview");
		await L.ev((s) => lab.app.vault.write(lab.app.vault.files.get("note.md"), s), `synced\n\n${text}`);
		await submit();
		assert.equal(await L.disk(), `synced\n\n![[${B}|100]]\n\nmiddle\n\n![[${B}|New|100]]`);
	});
	await t.test("the note was renamed", async () => {
		await open("preview");
		await L.ev(() => {
			const { vault } = lab.app;
			const file = vault.files.get("note.md");
			vault.files.delete("note.md");
			vault.disk.set("moved.md", vault.disk.get("note.md"));
			vault.disk.delete("note.md");
			file.path = "moved.md";
			vault.files.set("moved.md", file);
			vault.trigger("rename", file, "note.md");
		});
		await submit();
		assert.equal(await L.disk("moved.md"), `![[${B}|100]]\n\nmiddle\n\n![[${B}|New|100]]`);
		await L.hover(0);
		await L.tool("Align right");
		assert.match(await L.disk("moved.md"), /^!\[\[b_300x200\.png\|right\|100\]\]/);
	});
	await t.test("the link was deleted", async () => {
		await open("source");
		await L.ev(() => lab.view().editor.replaceRange("", { line: 3, ch: 0 }, { line: 4, ch: 100 }));
		await submit();
		assert.equal(await L.disk(), `![[${B}|100]]\n\nmiddle\n`);
		assert.match((await L.notices()).join(), /find/i);
	});
	ok();
});

test("a change is one undo step and keeps the rest of the note untouched", async () => {
	const text = `# Título\r\n\r\n![[${A}|300]]\r\n😀 end`.replaceAll("\r\n", "\n");
	await L.start(text, { files });
	const changes = await L.ev(() => lab.docChanges);
	await L.hover(0);
	await L.tool("Align center");
	assert.equal(await L.text(), text.replace("|300", "|center|300"));
	assert.equal((await L.ev(() => lab.docChanges)) - changes, 1);
	ok();
});

test("a picture that doesn't load: a notice beside it, never in the note's text", async () => {
	const text = "x\n\n![](https://img.test/broken_1.png)\n\nend";
	for (const mode of ["source", "preview"]) {
		await L.start([{ text, mode }]);
		await L.settle(300);
		assert.equal(await L.page.locator(".nis-broken-box:visible").count(), 1, mode);
		assert.equal(await L.text(), text);
	}
	// deleting the link takes the notice away
	await L.start(text);
	await L.settle(300);
	await L.ev(() => lab.view().editor.replaceRange("", { line: 2, ch: 0 }, { line: 2, ch: 100 }));
	await L.settle(300);
	assert.equal(await L.page.locator(".nis-broken-box").count(), 0);
	// loading it again takes the notice away, too
	await L.start([{ text, mode: "preview" }]);
	await L.settle(300);
	L.answer(/broken_1/, () => ({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"/>' }));
	await L.page.click(".nis-broken-actions button:has-text('Retry'):visible");
	await L.settle(300);
	assert.equal(await L.page.locator(".nis-broken-box:visible").count(), 0);
	ok();
});

test("pictures that were on the page before the plugin", async () => {
	await L.start([{ text: `![[${A}|center|Before|300]]\n\n![](https://img.test/broken_2.png)` }], { files, before: "notes" });
	await L.settle(400);
	assert.equal(await L.page.locator(".cm-content .nis-caption").textContent(), "Before");
	assert.equal(await L.page.locator(".nis-broken-box").count(), 1);
	ok();
});

test("commands act on the picture at the cursor, and follow the language", async () => {
	await L.start(`one\n![[${A}|300]] two ![[${B}|100]]`, { files });
	await L.ev(() => lab.view().editor.setCursor({ line: 0, ch: 0 }));
	assert.equal(await L.command("align-center-at-cursor"), false);
	await L.ev(() => lab.view().editor.setCursor({ line: 1, ch: 40 }));
	assert.equal(await L.command("align-center-at-cursor"), true);
	await L.settle();
	assert.equal(await L.text(), `one\n![[${A}|300]] two ![[${B}|center|100]]`);
	const names = () => L.ev(() => Array.from(lab.plugin.commands.values(), (c) => c.name));
	const english = await names();
	await L.ev(async () => {
		lab.plugin.settings.language = "zh-CN";
		await lab.plugin.saveSettings();
	});
	const chinese = await names();
	assert.equal(chinese.length, english.length);
	assert.ok(chinese.every((n) => /[\u4e00-\u9fff]/.test(n)), chinese.join());
	await L.hover(0);
	assert.ok(await L.page.locator(".nis-toolbar button[aria-label='右对齐']").count());
	ok();
});

test("a window of its own", async () => {
	await L.start([{ text: `![[${A}|300]]` }, { path: "two.md", text: `![[${B}|center|Two|100]]` }], { files });
	const [popup] = await Promise.all([L.context.waitForEvent("page"), L.ev(async () => void (window.popup = await lab.popout(1)))]);
	await L.settle(300);
	const point = async () => {
		const at = await L.ev(() => {
			const r = popup.document.querySelector(".cm-content img:not(.cm-widgetBuffer)").getBoundingClientRect();
			return [r.x + r.width / 2, r.y + r.height / 2];
		});
		await popup.mouse.move(1, 1);
		await popup.mouse.move(...at, { steps: 3 });
		await popup.waitForSelector(".nis-overlay:not(.nis-hidden)", { timeout: 2000 });
	};
	// the controls appear in the window the picture is in
	await point();
	await popup.click('.nis-toolbar button[aria-label="Align right"]');
	await L.settle(300);
	assert.equal(await L.text(1), `![[${B}|right|Two|100]]`);
	// pictures added there are laid out as well
	await L.ev(() => lab.view(1).editor.replaceRange("\n\n![[a_600x400.png|center|Three|200]]", { line: 0, ch: 100 }));
	await L.settle(200);
	assert.equal(await L.ev(() => popup.document.querySelectorAll(".nis-caption").length), 2);
	// a dialog in the window goes away with it, and lets go of the keyboard
	await L.ev(() => lab.focusWindow(popup));
	await point();
	await popup.click('.nis-toolbar button[aria-label="Caption"]');
	await L.settle();
	assert.equal(await L.ev(() => lab.modal?.containerEl.ownerDocument === popup.document), true);
	await L.ev(() => lab.closeWindow(popup, 1));
	await L.settle(300);
	assert.equal(await L.ev(() => lab.modal), null);
	assert.equal(await L.ev(() => lab.plugin.pages.size), 1);
	await L.hover(0);
	await L.tool("Align center");
	assert.equal(await L.text(), `![[${A}|center|300]]`);
	ok();
});

test("switched off, the plugin leaves nothing behind", async () => {
	const text = `![[${A}|center|cap|300]]\n\n![](https://img.test/broken_3.png)\n\n![one](https://img.test/x_300x200.png) ![two](https://img.test/y_300x200.png)`;
	await L.start([{ text, mode: "preview" }, { text }], { files });
	await L.settle(300);
	await L.hover(0);
	await L.tool("Caption");
	const left = await L.ev(async () => {
		lab.plugin.unload();
		await new Promise((done) => setTimeout(done, 700));
		const all = Array.from(document.body.querySelectorAll("*"));
		return {
			ours: all.filter((el) => Array.from(el.classList).some((c) => c.startsWith("nis-"))).map((el) => el.className),
			style: document.body.getAttribute("style") ?? "",
			modal: !!lab.modal,
		};
	});
	assert.deepEqual(left, { ours: [], style: "", modal: false });
	assert.equal(await L.text(1), text);
	ok();
});
