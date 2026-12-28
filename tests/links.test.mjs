// The code that rewrites links in people's notes: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { dice, load } from "./load.mjs";

const { anchorOf, findAnchor, findImageLinks, isMeaningfulCaption, keyOf, keysMatch, planEdit, serialize, writtenTarget } = await load("src/links.ts");
const { picturesShown } = await load("tests/e2e/fake-markdown.mjs");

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

test("what a note doesn't show as a picture is not taken for one", () => {
	const none = {
		"front matter": '---\ncover: "![[x.png]]"\n---\n',
		"an Obsidian comment": "%%![[x.png]]%%",
		"a comment over several lines": "%%\n![[x.png]]\n%%",
		"an HTML comment": "<!-- ![[x.png]] -->",
		"an escaped link": "\\![x](x.png)",
		"indented code": "text\n\n    ![[x.png]]",
		"code over two lines": "`one\n![[x.png]]`",
		"a formula": "$$\n![[x.png]]\n$$",
		"a fence in a list": "- ```\n  ![[x.png]]\n  ```",
		"code after a list that a rule ended": "- a\n---\n\n    ![[x.png]]",
		"an unclosed fence": "~~~\n![[x.png]]\n\n![[y.png]]",
	};
	for (const [what, text] of Object.entries(none)) assert.equal(findImageLinks(text).length, 0, what);
	const one = {
		"after front matter": '---\na: "![[y.png]]"\n---\n![[x.png]]',
		"a list that is indented far": "- a\n    - ![[x.png]]",
		"a paragraph that goes on indented": "text\n    ![[x.png]]",
		"a single backtick": "it`s ![[x.png]]",
		"a fence closed by a longer one": "```\n![[y.png]]\n`````\n![[x.png]]",
		"a heading right after a table": "| a | b |\n| - | - |\n| c | d |\n# ![[x.png|cap|30]]",
		"a price": "$5 ![[x.png]] $6",
		"a title in parentheses": "![a](x.png (title))",
		"alt text over a line break": "![one\ntwo](x.png)",
	};
	for (const [what, text] of Object.entries(one)) assert.deepEqual(findImageLinks(text).filter((l) => l.shown !== false).map((l) => l.target), ["x.png"], what);
});

/** Random notes, made of what makes parsing hard. */
function notes(seed, count) {
	const r = dice(seed);
	const pick = (list) => list[r(list.length)];
	return Array.from({ length: count }, () => {
		let k = 0;
		const image = () => {
			k++;
			return pick([`![[i${k}.png]]`, `![[i${k}.png|cap|30]]`, `![](i${k}.png)`, `![a](i${k}.png "t")`, `![a](<i ${k}.png>)`, `![x [y] z](i${k}(1).png)`, `[![a](i${k}.png)](u)`, `![a\\]b](i${k}.png)`]);
		};
		const word = () => pick(["text", "`code`", "`` a`b ``", "[link](u)", "*em*", "a | b", "\\`", "[x", "y]", "!", "$5", "1 < 2", "`", "\\"]);
		const some = () => Array.from({ length: 1 + r(4) }, () => (r(5) < 2 ? image() : r(12) ? word() : `\`${image()}\``)).join(pick([" ", " ", ""]));
		const line = () =>
			pick([some, some, () => "", () => "", () => `- ${some()}`, () => `  - ${some()}`, () => `> ${some()}`, () => `# ${some()}`, () => `    ${some()}`, () => "```", () => "~~~", () => "> ```", () => "---", () => `| ${some().replaceAll("|", "\\|")} | b |`, () => "| - | - |", () => "| a | b |", () => "<div>", () => "</div>", () => `1. ${some()}`])();
		return Array.from({ length: 1 + r(7) }, line).join("\n");
	});
}

test("agrees with a real Markdown parser on random notes", () => {
	let pictures = 0;
	const wrong = [];
	const all = notes(7, 20_000);
	for (const text of all) {
		const ours = findImageLinks(text).filter((l) => l.shown !== false).map(writtenTarget).join();
		const theirs = picturesShown(text).map((s) => s.replace(/\\$/, "")).join();
		if (theirs) pictures++;
		if (ours !== theirs) wrong.push(text);
	}
	assert.ok(pictures > 9000);
	// what is left are texts nobody writes, on which parsers differ among themselves
	assert.ok(wrong.length <= 20, `${wrong.length} of ${all.length}, e.g. ${JSON.stringify(wrong.sort((a, b) => a.length - b.length)[0])}`);
});

test("an edit changes one link and nothing else, or isn't made", () => {
	const r = dice(3);
	const pick = (list) => list[r(list.length)];
	let made = 0;
	for (const text of notes(11, 4000)) {
		const links = findImageLinks(text);
		for (const [i, link] of links.entries()) {
			const meta = { align: pick([null, "left", "center", "wrap-right"]), caption: pick(["", "Fig 1", "300", "left", "a ] b", "x\\", "ü 😀", "[[z]]", "`q`"]), width: pick([null, 20, 640]), height: null };
			const target = pick([undefined, undefined, "new pic.png", "https://e.org/a(1).png"]);
			const edit = planEdit(text, link, meta, target);
			if (!edit) continue;
			made++;
			assert.equal(edit.from, link.from);
			assert.equal(edit.to, link.to);
			const next = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
			const after = findImageLinks(next);
			assert.equal(after.length, links.length, JSON.stringify([text, next]));
			assert.deepEqual([after[i].align, after[i].width, writtenTarget(after[i])], [meta.align, meta.width, target ?? writtenTarget(link)], JSON.stringify([text, next]));
			after.forEach((l, k) => k === i || assert.equal(l.raw, links[k].raw));
		}
	}
	assert.ok(made > 3000, `${made} edits`);
});

test("a held link is found in the changed note, and never a different one", () => {
	const hold = (text, n) => anchorOf(text, findImageLinks(text)[n]);
	const at = (text, anchor) => findAnchor(text, anchor)?.from ?? null;
	const text = "one ![[a.png]] two\n\nthree ![[a.png]] four";
	// text above, below, a new equal link above
	assert.equal(at(`zero\n${text}`, hold(text, 1)), 31);
	assert.equal(at(`![[a.png]]\n${text}`, hold(text, 0)), 15);
	// another width was given to it meanwhile
	assert.equal(at("one ![[a.png|40]] two", hold("one ![[a.png]] two", 0)), 4);
	// it is gone; what is left is another one
	assert.equal(at("one  two\n\nthree ![[a.png]] four", hold(text, 0)), null);
	assert.equal(at("nothing", hold(text, 0)), null);
	// equal links in equal surroundings: go by their number, unless that changed
	const twins = "![[a.png]]\n![[a.png]]\n![[a.png]]";
	assert.equal(at(twins, hold(twins, 1)), 11);
	assert.equal(at("![[a.png]]\n![[a.png]]", hold(twins, 1)), null);
});

test("file names match however they are written", () => {
	for (const [a, b] of [["Pics/A B.png", "a%20b.png"], ["https://e.org/x.png?v=2#y", "x.png"], ["caf\u00e9.png", "cafe\u0301.png"], ["photo", "photo.jpg"], ["<a b.png>", "a b.png"]]) assert.ok(keysMatch(keyOf(a), keyOf(b)), `${a} ~ ${b}`);
	for (const [a, b] of [["a.png", "a.jpg"], ["a.png", "b.png"], ["", "a.png"]]) assert.ok(!keysMatch(keyOf(a), keyOf(b)), `${a} ≁ ${b}`);
	assert.equal(isMeaningfulCaption("a.png", "pics/a.png"), false);
	assert.equal(isMeaningfulCaption("A walk", "pics/a.png"), true);
});

test("the time needed grows with the length of a note, whatever is in it", () => {
	const time = (text) => {
		const start = performance.now();
		findImageLinks(text);
		return performance.now() - start;
	};
	for (const piece of ["![", "![[", "![a](", "`", "[", "![](x.png `", "<!--", "%%", "$$", "> ", "- ", "|", "\\", "![[x.png]] "]) {
		const ms = time(piece.repeat(100_000));
		assert.ok(ms < 1500, `${JSON.stringify(piece)} × 100000: ${Math.round(ms)} ms`);
	}
	assert.ok(time(`![](data:image/png;base64,${"A".repeat(8_000_000)})`) < 1500);
});
