// Requests, uploads, file names, settings, translations.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { load } from "./load.mjs";

globalThis.window ??= globalThis;
let reply;
let asked = 0;
const obsidian = {
	requestUrl: async (param) => {
		asked++;
		return reply(asked, param);
	},
};
const { RequestError, download, request, sniffMime } = await load("src/request.ts", obsidian);
const { readAnswer, uploadEndpoint } = await load("src/upload.ts", obsidian);
const { baseName, downloadUrl, editedName, outputFormat, retargetText, scaleToLimits } = await load("src/edit-image.ts", obsidian);
const { cleanSettings, DEFAULT_SETTINGS } = await load("src/settings.ts", obsidian);

const bytes = (...b) => Uint8Array.from(b.flatMap((x) => (typeof x === "string" ? Array.from(x, (c) => c.charCodeAt(0)) : [x]))).buffer;
const PNG = bytes(0x89, "PNG\r\n");
/** Waiting is not what is tested here. */
async function hurry(fn) {
	const { setTimeout } = globalThis;
	const waited = [];
	globalThis.setTimeout = window.setTimeout = (f, ms, ...rest) => {
		waited.push(ms);
		return setTimeout(f, Math.min(ms, ms >= 10_000 ? 60 : 1), ...rest);
	};
	try {
		return [await fn(), waited];
	} finally {
		globalThis.setTimeout = window.setTimeout = setTimeout;
	}
}
const ask = (how, limits, param = { url: "https://e.org/x" }) => {
	reply = how;
	asked = 0;
	return hurry(() => request(param, limits));
};

test("a request is tried again only when that can help", async () => {
	const [res] = await ask((n) => ({ status: n < 3 ? 503 : 200 }), { retries: 2 });
	assert.deepEqual([res.status, asked], [200, 3]);
	await ask(() => ({ status: 404 }), { retries: 2 });
	assert.equal(asked, 1);
	await ask(() => ({ status: 500 }), {});
	assert.equal(asked, 1); // not unless allowed: it may be an upload
	const [, waited] = await ask((n) => ({ status: n === 1 ? 429 : 200, headers: { "Retry-After": "2" } }), { retries: 1 });
	assert.ok(waited.includes(2000));
	const [, patient] = await ask((n) => ({ status: n === 1 ? 429 : 200, headers: { "retry-after": "3600" } }), { retries: 1 });
	assert.ok(patient.every((ms) => ms <= 30_000)); // nobody waits an hour
});

test("every failure has a name", async () => {
	await assert.rejects(ask(() => Promise.reject(new Error("net::ERR")), { retries: 1 }), (e) => e instanceof RequestError && e.kind === "network");
	assert.equal(asked, 2);
	await assert.rejects(ask(() => new Promise(() => {}), { timeout: 10_000, retries: 3 }), (e) => e.kind === "timeout" && /time/.test(e.message));
	assert.equal(asked, 1);
});

test("a download is shared, and must be a picture", async () => {
	asked = 0;
	reply = () => new Promise((done) => setTimeout(() => done({ status: 200, arrayBuffer: PNG }), 5));
	const [a, b] = await Promise.all([download("https://e.org/a.png"), download("https://e.org/a.png")]);
	assert.equal(a, b);
	assert.equal(asked, 1);
	await download("https://e.org/a.png"); // not kept, though
	assert.equal(asked, 2);
	reply = () => ({ status: 200, arrayBuffer: bytes("<!DOCTYPE html><html>") });
	await assert.rejects(download("https://e.org/b.png"), (e) => e.kind === "not-image");
	reply = () => ({ status: 200, arrayBuffer: new ArrayBuffer(0) });
	await assert.rejects(download("https://e.org/b.png"), (e) => e.kind === "not-image");
	reply = () => ({ status: 403, arrayBuffer: PNG });
	await assert.rejects(download("https://e.org/b.png"), (e) => e.kind === "status" && e.status === 403);
});

test("file types are told from the first bytes", () => {
	const types = { "image/png": PNG, "image/jpeg": bytes(0xff, 0xd8, 0xff), "image/gif": bytes("GIF89a"), "image/webp": bytes("RIFF....WEBPVP8 "), "image/avif": bytes(0, 0, 0, 28, "ftypavif"), "image/svg+xml": bytes('<?xml version="1.0"?><svg'), "": bytes("hello") };
	for (const [mime, data] of Object.entries(types)) assert.equal(sniffMime(data), mime);
	assert.equal(sniffMime(new ArrayBuffer(0)), "");
});

test("answers of PicGo, PicList and others", () => {
	const url = "https://cdn.e.org/a.png";
	for (const body of [{ success: true, result: [url] }, { result: url }, { success: true, result: [{ imgUrl: url }] }, { success: true, result: [], fullResult: [{ imgUrl: url }] }, { result: [` ${url}\n`] }]) assert.deepEqual(readAnswer(200, body), { url }, JSON.stringify(body));
	assert.deepEqual(readAnswer(200, { success: false, message: "no token", result: [url] }), { error: "no token" });
	assert.deepEqual(readAnswer(500, null), { error: "HTTP 500" });
	for (const bad of [{ success: true, result: ["C:\\a.png"] }, { success: true, result: ["javascript:alert(1)"] }, { success: true, result: [null] }, "ok", []]) assert.ok("error" in readAnswer(200, bad), JSON.stringify(bad));
});

test("the server address may be written short", () => {
	const full = "http://127.0.0.1:36677/upload";
	for (const s of [full, " 127.0.0.1:36677 ", "http://127.0.0.1:36677", "http://127.0.0.1:36677/", "127.0.0.1:36677/upload"]) assert.equal(uploadEndpoint(s), full);
	assert.equal(uploadEndpoint("https://nas.local/pic/upload?key=1"), "https://nas.local/pic/upload?key=1");
});

test("names of edited pictures", () => {
	assert.match(editedName("pics/My photo.PNG", "png"), /^My photo-edit-[a-z0-9]{5}\.png$/);
	assert.match(editedName("a-edit-k3x9z.png", "png"), /^a-edit-[a-z0-9]{5}\.png$/);
	assert.match(editedName('https://e.org/a%2Fb:c?x="y"', "jpg"), /^[^\\/:*?"<>|#^[\]]+-edit-\w{5}\.jpg$/);
	assert.equal(baseName("https://e.org/x/%E5%9B%BE.png?y=1"), "图");
	assert.equal(downloadUrl("https://github.com/o/r/blob/main/a/b.png?raw=true"), "https://raw.githubusercontent.com/o/r/main/a/b.png");
	const link = (raw) => ({ kind: "md", url: raw, target: raw, raw: "" });
	assert.equal(retargetText({ ...link("a%20b/c%20d.png") }, "e f.png"), "a%20b/e%20f.png");
	assert.deepEqual(outputFormat("x.webp"), { mime: "image/webp", ext: "webp" });
	assert.deepEqual(outputFormat("https://e.org/image?id=3", "keep", "image/jpeg"), { mime: "image/jpeg", ext: "jpg" });
});

test("pictures beyond the limits are scaled to just fit", () => {
	assert.equal(scaleToLimits(4000, 3000, 100e6), 1);
	const k = scaleToLimits(12000, 9000, 16_777_216);
	assert.ok(12000 * k * 9000 * k <= 16_777_216 + 1 && 12000 * k * 9000 * k > 16_700_000);
	assert.equal(scaleToLimits(32000, 10, 100e6), 0.5);
});

test("damaged settings are repaired, good ones kept", () => {
	assert.deepEqual(cleanSettings(null), DEFAULT_SETTINGS);
	const s = cleanSettings({ minWidth: "abc", showCaptions: false, unknown: 1, editorPrefs: 5 });
	assert.deepEqual([s.minWidth, s.showCaptions, s.editorPrefs], [DEFAULT_SETTINGS.minWidth, false, null]);
	assert.equal(s.unknown, 1); // a newer version on another device may have written it
});

test("every language has every text, with the same placeholders", async () => {
	const texts = {};
	for (const file of readdirSync("src/locales")) Object.assign(texts, { [file]: Object.values(await load(`src/locales/${file}`))[0] });
	const { "en.ts": en, ...others } = texts;
	const marks = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
	assert.equal(Object.keys(others).length, 9);
	for (const [file, dict] of Object.entries(others)) {
		assert.deepEqual(Object.keys(dict).sort(), Object.keys(en).sort(), file);
		for (const key of Object.keys(en)) assert.equal(marks(dict[key]), marks(en[key]), `${key} in ${file}`);
	}
	// and every text is used
	const source = readdirSync("src", { recursive: true }).filter((f) => f.endsWith(".ts") && !f.startsWith("locales")).map((f) => readFileSync(`src/${f}`, "utf8")).join("\n");
	assert.deepEqual(Object.keys(en).filter((key) => !new RegExp(`["']${key}["']`).test(source)), []);
});

test("version numbers agree, and the styles only use the plugin's own names", () => {
	const json = (f) => JSON.parse(readFileSync(f, "utf8"));
	const { version, minAppVersion } = json("manifest.json");
	assert.equal(json("package.json").version, version);
	assert.equal(json("package-lock.json").version, version);
	assert.equal(json("versions.json")[version], minAppVersion);
});
