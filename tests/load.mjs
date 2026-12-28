import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "image-studio-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** What the source files import from Obsidian as values. Empty classes unless a test gives more. */
const NAMES = ["App", "Component", "FileSystemAdapter", "MarkdownView", "Menu", "Modal", "Notice", "Plugin", "PluginSettingTab", "Setting", "TFile"];

/** A source file as a module that runs in Node. `obsidian`: what it finds in place of Obsidian. */
export async function load(file, obsidian = {}) {
	const given = (globalThis.__obsidian = {
		...Object.fromEntries(NAMES.map((name) => [name, class {}])),
		getLanguage: () => "en",
		normalizePath: (p) => p,
		requestUrl: async () => ({ status: 200 }),
		requireApiVersion: () => true,
		setIcon() {},
		Platform: { isMobile: false },
		...obsidian,
	});
	const stub = {
		name: "obsidian",
		setup(b) {
			b.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "stub" }));
			b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `const all = globalThis.__obsidian;\n${Object.keys(given).map((k) => `export const ${k} = all.${k};`).join("\n")}` }));
		},
	};
	const outfile = join(dir, `${n++}.cjs`);
	await build({ entryPoints: [file], bundle: true, format: "cjs", platform: "node", outfile, plugins: [stub] });
	return createRequire(import.meta.url)(outfile);
}

/** Random numbers that are the same every time. */
export function dice(seed) {
	return (n) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
}
