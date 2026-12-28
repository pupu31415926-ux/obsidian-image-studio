/**
 * Starts Chrome with the fake workspace and the built plugin (main.js, styles.css) in it.
 *
 *   PLUGIN_DIR   folder with main.js and styles.css to test (default: this repository)
 *   CHROME_PATH  browser to use (default: the installed Chrome)
 *   E2E_PACE     wait this many times longer (for slow machines)
 *   E2E_THROTTLE slow the browser down this many times (to see whether the tests can bear it)
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const PLUGIN_DIR = process.env.PLUGIN_DIR ?? here("../..");

const PACE = Number(process.env.E2E_PACE) || 1;

/** A checkerboard PNG. Its two colors tell pictures apart. */
export function png(w, h, [r, g, b] = [90, 140, 220]) {
	const raw = Buffer.alloc((w * 3 + 1) * h);
	for (let y = 0, at = 0; y < h; y++) {
		raw[at++] = 0;
		for (let x = 0; x < w; x++) {
			const odd = ((x / 40) | 0) + ((y / 40) | 0) & 1;
			raw[at++] = odd ? 240 : r;
			raw[at++] = odd ? 200 : g;
			raw[at++] = odd ? 90 : b;
		}
	}
	const chunk = (type, data) => {
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		out.write(type, 4, "latin1");
		data.copy(out, 8);
		out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(w, 0);
	head.writeUInt32BE(h, 4);
	head.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

let page_js = null;
async function pageCode() {
	page_js ??= build({
		entryPoints: [here("fake-workspace.mjs")],
		bundle: true,
		write: false,
		format: "iife",
		alias: { obsidian: here("fake-obsidian.mjs") },
		logLevel: "silent",
	}).then((r) => r.outputFiles[0].text);
	return page_js;
}

export async function startLab({ mobile = false, dir = PLUGIN_DIR, args = [] } = {}) {
	const browser = await chromium.launch({
		...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
		args: ["--js-flags=--expose-gc", "--no-proxy-server", ...args],
	});
	const context = await browser.newContext(
		mobile ? { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : { viewport: { width: 1100, height: 800 } },
	);
	const lab = { browser, context, errors: [], requests: [], answers: [] };
	const jpeg = {};
	const watch = (p) => {
		p.on("pageerror", (e) => lab.errors.push(String(e.stack ?? e)));
		p.on("console", (m) => {
			if (m.type() === "error" && !/Failed to load resource/.test(m.text())) lab.errors.push(m.text());
		});
	};
	context.on("page", watch);

	const [code, app, css, plugin] = await Promise.all([pageCode(), readFile(here("app.css"), "utf8"), readFile(`${dir}/styles.css`, "utf8"), readFile(`${dir}/main.js`, "utf8")]);
	await context.route("**/*", async (route) => {
		const url = route.request().url();
		const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
		if (url === "https://lab.test/") {
			return route.fulfill({ contentType: "text/html", body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${app}</style><style>${css}</style><body class="theme-light"></body>` });
		}
		if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
		lab.requests.push(`${route.request().method()} ${url}`);
		// a test's own answers come first
		const own = lab.answers.find((a) => a.match.test(url));
		if (own) {
			const r = await own.reply(route.request(), ++own.count);
			if (r === "hang") return; // never answered
			if (r === "abort") return route.abort();
			if (r) return route.fulfill({ ...r, headers: { ...cors, ...r.headers } });
		}
		if (/broken|missing/.test(url)) return route.fulfill({ status: 404, headers: cors, body: "not found" });
		const size = /(\d+)x(\d+)/.exec(url);
		const [w, h] = size ? [Number(size[1]), Number(size[2])] : [600, 400];
		if (/\.jpe?g|jpeg/.test(url)) {
			jpeg[`${w}x${h}`] ??= Buffer.from(
				await lab.page.evaluate(([w, h]) => {
					const c = new OffscreenCanvas(w, h);
					const g = c.getContext("2d");
					g.fillStyle = "#58c";
					g.fillRect(0, 0, w, h);
					return c.convertToBlob({ type: "image/jpeg" }).then((b) => b.arrayBuffer()).then((b) => btoa(String.fromCharCode(...new Uint8Array(b))));
				}, [w, h]),
				"base64",
			);
			return route.fulfill({ contentType: "image/jpeg", headers: cors, body: jpeg[`${w}x${h}`] });
		}
		return route.fulfill({ contentType: "image/png", headers: cors, body: png(w, h) });
	});

	const page = await context.newPage();
	lab.page = page;
	if (process.env.E2E_THROTTLE) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: Number(process.env.E2E_THROTTLE) });
	await page.goto("https://lab.test/");
	await page.addScriptTag({ content: code });
	if (mobile) await page.evaluate(() => Object.assign(lab.obsidian.Platform, { isDesktop: false, isDesktopApp: false, isMobile: true, isMobileApp: true, isPhone: true, isAndroidApp: true, isLinux: false }));
	await page.addScriptTag({ content: `lab.define((module, exports, require) => {${plugin}\n});\n//# sourceURL=plugin.js` });

	Object.assign(lab, {
		/** Answer requests whose address matches: reply(request, nth) → response | "hang" | "abort". */
		answer: (match, reply) => lab.answers.unshift({ match, reply, count: 0 }),
		async start(notes, opts = {}) {
			lab.requests.length = 0;
			lab.errors.length = 0;
			lab.answers.length = 0;
			await page.mouse.move(1, 1);
			await page.evaluate(([n, o]) => lab.start(n, o), [typeof notes === "string" ? [{ text: notes }] : notes, opts]);
			await lab.settle();
		},
		/** Wait until pictures have loaded and the plugin had time to react. */
		async settle(ms = 200) {
			await page.waitForTimeout(ms * PACE);
		},
		ev: (fn, arg) => page.evaluate(fn, arg),
		text: (i = 0) => page.evaluate((i) => lab.text(i), i),
		disk: (path) => page.evaluate((p) => lab.disk(p), path),
		notices: () => page.evaluate(() => lab.notices.map((n) => n.text)),
		command: (id) => page.evaluate((id) => lab.command(id), id),
		img: (n = 0, view = 0) => page.locator(".workspace-leaf-content").nth(view).locator("img:not(.cm-widgetBuffer):visible").nth(n),
		async hover(n = 0, view = 0) {
			await page.mouse.move(1, 1);
			await page.waitForTimeout(40 * PACE);
			await lab.img(n, view).scrollIntoViewIfNeeded();
			const b = await lab.img(n, view).boundingBox();
			await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 2 });
			await page.waitForSelector(".nis-overlay:not(.nis-hidden)", { timeout: 3000 * PACE });
			await page.waitForTimeout(80 * PACE);
		},
		async tool(label) {
			await page.click(`.nis-toolbar button[aria-label="${label}"]`);
			await lab.settle(120);
		},
		async close() {
			await browser.close();
		},
	});
	return lab;
}
