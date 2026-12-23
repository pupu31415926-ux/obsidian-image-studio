// The code that rewrites links in people's notes: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({ entryPoints: ["src/links.ts"], bundle: true, format: "esm", write: false });
const { findImageLinks, serialize } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

/** The note after changing its n-th image link. */
function change(text, patch, n = 0) {
	const link = findImageLinks(text)[n];
	return text.slice(0, link.from) + serialize(link, { ...link, ...patch }, patch.target) + text.slice(link.to);
}

test("width, alignment and caption are written and read back", () => {
	const text = change("a ![[x.png]] b", { width: 300, align: "center", caption: "At sea" });
	assert.equal(text, "a ![[x.png|center|At sea|300]] b");
	const { width, align, caption } = findImageLinks(text)[0];
	assert.deepEqual({ width, align, caption }, { width: 300, align: "center", caption: "At sea" });
});

test("in a table the separator is escaped, elsewhere it is not", () => {
	const table = "| A | B |\n| --- | --- |\n| ![[x.png]] | y |";
	assert.equal(change(table, { width: 300 }), "| A | B |\n| --- | --- |\n| ![[x.png\\|300]] | y |");
	assert.equal(change(`> ${table.replaceAll("\n", "\n> ")}`, { width: 300 }).split("\n")[2], "> | ![[x.png\\|300]] | y |");
	assert.equal(change(`${table}\n\n![[z.png]]`, { width: 300 }, 1).split("\n").pop(), "![[z.png|300]]");
	assert.equal(change("a | b\n![[x.png]]", { width: 300 }), "a | b\n![[x.png|300]]");
});

test("a caption that looks like a width or an alignment stays a caption", () => {
	for (const caption of ["2024", "300x200", "left", "Center"]) {
		for (const link of ["![[x.png]]", "![](x.png)", "![[x.png|40]]", "![right](x.png)"]) {
			const before = findImageLinks(link)[0];
			const after = findImageLinks(change(link, { caption }))[0];
			assert.deepEqual([after.caption, after.width, after.align], [caption, before.width, before.align], `${caption} in ${link}`);
		}
	}
});

test("addresses with parentheses", () => {
	assert.equal(change("![](photo%20(1).png)", { width: 300 }), "![300](photo%20(1).png)");
	assert.equal(findImageLinks("![](https://e.org/File_(x).png)")[0].target, "https://e.org/File_(x).png");
	assert.equal(change("![](x.png)", { target: "a(b.png" }), "![](<a(b.png>)");
});

test("links in code are left alone", () => {
	assert.equal(findImageLinks("```\n![[x.png]]\n```\n`![[x.png]]`").length, 0);
	assert.equal(findImageLinks("> ```\n> ![[x.png]]\n> ```\n> ![[x.png]]").length, 1);
	assert.equal(findImageLinks("```one line``` ![[x.png]]").length, 1);
});
