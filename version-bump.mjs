// npm run bump 1.12.0 — writes the version to every file that has it. The release tag must be the same.
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
	console.error("Usage: npm run bump 1.2.3");
	process.exit(1);
}
const edit = (file, change) => {
	const text = readFileSync(file, "utf8");
	const data = JSON.parse(text);
	change(data);
	writeFileSync(file, JSON.stringify(data, null, /^[ \t]+/m.exec(text)?.[0] ?? "\t") + "\n");
};
let minAppVersion;
edit("manifest.json", (m) => {
	m.version = version;
	({ minAppVersion } = m);
});
edit("package.json", (p) => (p.version = version));
edit("package-lock.json", (l) => (l.version = l.packages[""].version = version));
edit("versions.json", (v) => (v[version] = minAppVersion));
process.stdout.write(`${version} (needs Obsidian ${minAppVersion}). Now add it to CHANGELOG.md.\n`);
