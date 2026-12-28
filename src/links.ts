/**
 * Parsing and serialising image links in Markdown source.
 *
 * Image Studio stores everything in the link itself so notes stay portable:
 *
 *   ![[photo.png|center|A caption|420]]
 *   ![center|A caption|420](photo.png)
 *
 * Segments after the target are read as  [align] | [caption...] | [width(xheight)]
 * – the last segment is the size if it is numeric (Obsidian's own syntax),
 * – the first segment is the alignment if it is left / center / right,
 * – anything in between is the caption (an empty segment beside it keeps a caption such as "left"
 *   or "2024" from being read as one of the other two).
 * Inside Markdown tables the separator is escaped (`\|`) and that is preserved.
 */

/** left/center/right: block alignment. wrap-left/wrap-right: image floats and text flows around it. */
export type Align = "left" | "center" | "right" | "wrap-left" | "wrap-right";
export const ALIGNS: readonly Align[] = ["left", "center", "right", "wrap-left", "wrap-right"];

export interface Meta {
	align: Align | null;
	caption: string;
	width: number | null;
	height: number | null;
}

export interface ImageLink extends Meta {
	kind: "wiki" | "md";
	from: number;
	to: number;
	/** File path / URL used to match the rendered <img>. */
	target: string;
	/** Inside a table: segments are written with `\|` between them, or they would split the cell. */
	escaped: boolean;
	/** wiki: target incl. #subpath as written. */
	linkpath: string;
	/** md: url as written (may be <...>). */
	url: string;
	/** md: optional title incl. leading whitespace. */
	title: string;
	/** The link exactly as written in the note. */
	raw: string;
	/** false: it is there, but shows no picture (a table cell split by its `|`). */
	shown?: boolean;
}

const IMAGE_EXT = /\.(png|jpe?g|gif|bmp|svg|webp|avif|tiff?|ico|heic|heif|jfif)$/i;

export function isImagePath(p: string): boolean {
	return IMAGE_EXT.test(p.trim().replace(/[?#].*$/, ""));
}

/** A local target without any file extension (e.g. `image001`); may still resolve to an image. */
function hasNoExtension(p: string): boolean {
	const clean = p.trim().replace(/[?#].*$/, "");
	if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean)) return false;
	const last = clean.split(/[\\/]/).pop() ?? clean;
	return !last.includes(".");
}

const EXT_RE = /\.[a-z0-9]{1,5}$/i;
/** Compare image keys; tolerant of a missing extension on one side. */
export function keysMatch(a: string, b: string): boolean {
	if (a === b) return true;
	if (!a || !b || (EXT_RE.test(a) && EXT_RE.test(b))) return false;
	return a.replace(EXT_RE, "") === b.replace(EXT_RE, "");
}

/** A key without its extension: keys that match have the same stem. */
export const stemOf = (key: string): string => key.replace(EXT_RE, "");

/** Normalised key (lower-cased file name) used to match source links with rendered images. */
export function keyOf(p: string): string {
	let s = (p || "").trim();
	if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1);
	if (/^data:/i.test(s)) return s.slice(0, 64).toLowerCase();
	s = s.replace(/[?#].*$/, "");
	try {
		s = decodeURIComponent(s);
	} catch {
		/* keep as is */
	}
	const seg = s.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? s;
	// macOS writes é as e + accent: the same name has to give the same key
	return seg.normalize("NFC").toLowerCase();
}

const SIZE_RE = /^(\d+)(?:\s*x\s*(\d+))?$/i;
const isAlign = (s: string): boolean => (ALIGNS as readonly string[]).includes(s.trim().toLowerCase());

export function parseSegments(segments: string[]): Meta {
	const s = segments.map((x) => x.trim());
	let width: number | null = null;
	let height: number | null = null;
	if (s.length) {
		const m = SIZE_RE.exec(s[s.length - 1]);
		if (m) {
			width = parseInt(m[1], 10);
			height = m[2] ? parseInt(m[2], 10) : null;
			s.pop();
		}
	}
	let align: Align | null = null;
	if (s.length && isAlign(s[0])) {
		align = s.shift()!.toLowerCase() as Align;
	}
	const caption = s.filter((x) => x !== "").join("|");
	return { align, caption, width, height };
}

// ── reading a note ─────────────────────────────────────────────────────

const DELIMITER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const QUOTE_RE = /^(?: {0,3}>[ \t]?)+/;
const LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const FENCE_RE = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/;
/** HTML that starts a block whose content is not read as Markdown (CommonMark, HTML blocks 1, 6 and 7). */
const RAW_HTML_RE = /^ {0,3}(?:<(pre|script|style|textarea)(?=[\s>]|$)|<!--)/i;
const HTML_BLOCK_RE =
	/^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s>]|\/>|$)/i;
const HTML_TAG_LINE_RE = /^ {0,3}<(?:[a-z][a-z0-9-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?|\/[a-z][a-z0-9-]*\s*)>\s*$/i;

/** A heading or a rule: a block of one line. */
const ALONE_RE = /^ {0,3}(?:#{1,6}(?:\s|$)|(?:-[ \t]*){3,}\s*$|(?:\*[ \t]*){3,}\s*$|(?:_[ \t]*){3,}\s*$)/;
/** A line that ends the paragraph before it, without a blank line between them. */
const INTERRUPT_RE = / {0,3}(?:>|#{1,6}(?:\s|$)|`{3,}[^`]*$|~{3}|[-*+][ \t]+\S|1[.)][ \t]+\S|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|<!--|<\/?(?:pre|script|style|textarea)(?=[\s>]|$))/i;

function cellCount(row: string): number {
	return row.replace(/\\\|/g, "").trim().replace(/^\||\|$/g, "").split("|").length;
}

/** Width of the white space a line starts with (a tab reaches the next multiple of four). */
function indentOf(line: string): number {
	let n = 0;
	for (let i = 0; i < line.length; i++) {
		if (line[i] === " ") n++;
		else if (line[i] === "\t") n += 4 - (n % 4);
		else break;
	}
	return n;
}

/** The address of a Markdown link as it is meant: without <…> and backslash escapes. */
function plainUrl(url: string): string {
	return url.startsWith("<") ? url.replace(/^<|>$/g, "") : url.replace(/\\([()\\])/g, "$1");
}

/** The path or URL an image link is written with (no <…>, no #subpath). */
export function writtenTarget(link: ImageLink): string {
	return link.kind === "wiki" ? link.linkpath.split("#")[0].trim() : plainUrl(link.url);
}

function wikiLink(raw: string, from: number): ImageLink | null {
	const inner = raw.slice(3, -2);
	const parts = inner.split(/\\?\|/);
	const linkpath = parts[0];
	const target = linkpath.split("#")[0].trim();
	if (!isImagePath(target) && !hasNoExtension(target)) return null;
	return { kind: "wiki", raw, from, to: from + raw.length, target, escaped: inner.includes("\\|"), linkpath, url: "", title: "", ...parseSegments(parts.slice(1)) };
}

function mdLink(raw: string, from: number, alt: string, url: string, title: string): ImageLink | null {
	const target = plainUrl(url);
	if (!isImagePath(target) && !hasNoExtension(target) && !/^(https?:|data:image\/)/i.test(target)) return null;
	return { kind: "md", raw, from, to: from + raw.length, target, escaped: alt.includes("\\|"), linkpath: "", url, title, ...parseSegments(alt ? alt.split(/\\?\|/) : []) };
}

/**
 * Reads a note once, from start to end, and collects its image links.
 *
 * It follows the block structure (CommonMark plus Obsidian's own syntax) as far as that decides
 * whether a link is a picture: links in code, comments (`%%…%%`, `<!--…-->`), math, front matter and
 * raw HTML are not. Counting such a link would make the plugin mistake one picture for another where
 * the same file is shown twice. Every character is looked at a fixed number of times, so no text,
 * however odd, can make it slow.
 */
class NoteReader {
	readonly links: ImageLink[] = [];
	private pos = 0;

	/** Positions of `[` that are still open in this paragraph. */
	private open: number[] = [];
	/** Content columns of the list items the current line is in. */
	private lists: number[] = [];
	/** Where the text of the innermost one starts. */
	private get column(): number {
		return this.lists[this.lists.length - 1] ?? 0;
	}
	private depth = 0;
	/** No paragraph is open: the line before was blank, a heading, the end of a code block… */
	private fresh = true;
	private table = false;
	private oneLine = false;
	/** End of the paragraph the last backtick search looked at, and the run lengths it lacks. */
	private noTicks: { end: number; lengths: Set<number> } = { end: -1, lengths: new Set() };
	private noComment = { "%%": false, "-->": false };

	constructor(private text: string) {}

	read(): ImageLink[] {
		const { text } = this;
		this.skipFrontMatter();
		while (this.pos < text.length) this.line();
		return this.links;
	}

	private lineEnd(from: number): number {
		const nl = this.text.indexOf("\n", from);
		return nl < 0 ? this.text.length : nl;
	}

	private skipFrontMatter(): void {
		if (!/^---[ \t]*\r?\n/.test(this.text.slice(0, 16))) return;
		const end = /\n---[ \t]*\r?(?:\n|$)/g;
		end.lastIndex = 3;
		const m = end.exec(this.text);
		if (m) this.pos = m.index + m[0].length;
	}

	private newParagraph(): void {
		this.open.length = 0;
	}

	/** One line (or everything up to the end of a block that starts on it). */
	private line(): void {
		const { text } = this;
		const start = this.pos;
		const end = this.lineEnd(start);
		const raw = text.slice(start, end);
		const quote = raw.includes(">") ? QUOTE_RE.exec(raw)?.[0] ?? "" : "";
		const depth = quote ? quote.split(">").length - 1 : 0;
		const line = quote ? raw.slice(quote.length) : raw;
		const blank = !line.trim();
		// a line without `>` may still continue a quoted paragraph
		const goesOn = depth < this.depth && !blank && !this.fresh && line.search(INTERRUPT_RE) !== 0 && !HTML_BLOCK_RE.test(line);
		if (depth !== this.depth && !goesOn) {
			this.newParagraph();
			this.lists.length = 0;
			this.depth = depth;
			this.table = false;
			this.fresh = true;
		}
		if (blank) {
			this.newParagraph();
			this.table = false;
			this.fresh = true;
			this.pos = end + 1;
			return;
		}

		if (!this.fresh && /^ {0,3}(?:-+|=+)\s*$/.test(line) && indentOf(line) >= this.column) {
			// the underline of a heading (left of a list item's text it is a rule, and ends the list)
			this.endBlock();
			this.pos = end + 1;
			return;
		}
		const indent = this.listItems(line);
		const room = indent - this.column;
		// text indented by four columns after a blank line is code
		if (room >= 4 && this.fresh) {
			this.newParagraph();
			this.pos = end + 1;
			return;
		}

		const body = this.markerLength ? line.slice(this.markerLength) : line;
		const fence = room < 4 && (body.includes("```") || body.includes("~~~")) ? FENCE_RE.exec(body) : null;
		if (fence) {
			this.endBlock();
			this.pos = this.fenceEnd(fence[1], end + 1);
			return;
		}
		if (body.includes("<") && room < 4 && this.htmlBlock(body, start, end)) return;
		if (body.trimStart().startsWith("$$") && this.mathBlock(start + raw.indexOf("$$"))) return;

		const alone = ALONE_RE.test(body);
		if (this.table && !alone) this.newParagraph();
		else if (alone) this.table = false;
		else if (line.includes("|") && this.startsTable(line, end + 1, depth)) {
			this.table = true;
			this.newParagraph();
		}
		if (alone) this.newParagraph();
		this.oneLine = alone;
		this.inline(start + quote.length, end);
		this.oneLine = false;
		this.fresh = alone || !body.trim(); // (or an empty list item)
		if (alone) this.newParagraph();
	}

	private endBlock(): void {
		this.newParagraph();
		this.table = false;
		this.fresh = true;
	}

	/** Characters taken by the list markers at the start of the current line. */
	private markerLength = 0;

	/** Follow the lists this line opens or leaves. Returns the column its text starts at. */
	private listItems(line: string): number {
		let indent = indentOf(line);
		this.markerLength = 0;
		let rest = line;
		let column = 0;
		let m = LIST_RE.exec(rest);
		const endsList = !m && (this.fresh || ALONE_RE.test(line) || HTML_BLOCK_RE.test(line) || /^ {0,3}(?:`{3}|~{3}|>)/.test(line));
		if (endsList) while (this.lists.length && indent < this.column) this.lists.pop();
		while (m) {
			const at = column + indentOf(m[1]);
			// "- - -" is a rule, and four columns further in it is code or text
			if (/^[ \t]*(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,})$/.test(rest)) break;
			while (this.lists.length && at < this.column) this.lists.pop();
			if (at - this.column >= 4) break;
			const after = m[3].length > 4 || !m[3] ? 1 : indentOf(m[3]);
			column = at + m[2].length + after;
			this.lists.push(column);
			this.newParagraph();
			this.table = false;
			const taken = m[1].length + m[2].length + (m[3].length > 4 ? 1 : m[3].length);
			this.markerLength += taken;
			rest = rest.slice(taken);
			indent = column + indentOf(rest);
			// a marker is followed by a fresh start, as after a blank line
			this.fresh = true;
			m = LIST_RE.exec(rest);
		}
		return indent;
	}

	/** Where the text after a fenced code block goes on. */
	private fenceEnd(mark: string, from: number): number {
		const { text } = this;
		const { column } = this;
		for (let at = from; at < text.length; ) {
			const end = this.lineEnd(at);
			let line = text.slice(at, end);
			if (this.depth) {
				const quote = QUOTE_RE.exec(line)?.[0] ?? "";
				if (quote.split(">").length - 1 < this.depth) return at; // the quote ended, and the code with it
				line = line.slice(quote.length);
			}
			const body = line.trim();
			if (body && column && indentOf(line) < column) return at; // the list item ended
			if (body.length >= mark.length && indentOf(line) - column < 4 && body === mark[0].repeat(body.length)) return end + 1;
			at = end + 1;
		}
		return text.length;
	}

	/** Raw HTML is shown as it is, up to a blank line (or its closing tag). */
	private htmlBlock(body: string, start: number, end: number): boolean {
		const { text } = this;
		const raw = RAW_HTML_RE.exec(body);
		if (raw) {
			const close = raw[1] ? new RegExp(`</${raw[1]}>`, "gi") : /-->/g;
			close.lastIndex = start;
			const m = close.exec(text);
			this.endBlock();
			this.pos = m ? this.lineEnd(m.index) + 1 : text.length;
			return true;
		}
		if (!HTML_BLOCK_RE.test(body) && !(this.fresh && HTML_TAG_LINE_RE.test(body))) return false;
		this.endBlock();
		let at = end + 1;
		while (at < text.length) {
			const e = this.lineEnd(at);
			let line = text.slice(at, e);
			if (this.depth) {
				const quote = QUOTE_RE.exec(line)?.[0] ?? "";
				if (!quote) break;
				line = line.slice(quote.length);
			}
			if (!line.trim()) break;
			at = e + 1;
		}
		this.pos = at;
		return true;
	}

	private mathBlock(at: number): boolean {
		const close = this.text.indexOf("$$", at + 2);
		if (close < 0) return false;
		this.endBlock();
		this.inline(close + 2, this.lineEnd(close));
		return true;
	}

	/** Is this the header row of a table: the next line has a dash cell for each of its cells? */
	private startsTable(line: string, next: number, depth: number): boolean {
		const { text } = this;
		if (next >= text.length) return false;
		let below = text.slice(next, this.lineEnd(next));
		if (!below.includes("-") || !below.includes("|")) return false;
		if (depth) {
			const quote = QUOTE_RE.exec(below)?.[0] ?? "";
			if (quote.split(">").length - 1 !== depth) return false;
			below = below.slice(quote.length);
		}
		return DELIMITER_RE.test(below) && cellCount(below) === cellCount(line);
	}

	/** End of the paragraph that `at` is in: the first later line that is blank or starts something else. */
	private paragraphEnd(at: number): number {
		const { text } = this;
		let end = this.lineEnd(at);
		if (this.table || this.oneLine) return end;
		while (end < text.length) {
			const next = this.lineEnd(end + 1);
			let line = text.slice(end + 1, next);
			const quote = line.includes(">") ? QUOTE_RE.exec(line)?.[0] ?? "" : "";
			if (quote.split(">").length - 1 > this.depth) break;
			line = line.slice(quote.length);
			if (!line.trim() || (this.lists.length ? line.trimStart() : line).search(INTERRUPT_RE) === 0 || HTML_BLOCK_RE.test(line)) break;
			end = next;
		}
		return end;
	}

	/** The end of the code that a run of `n` backticks at `at` opens, or -1. */
	private codeEnd(at: number, n: number): number {
		if (at >= this.noTicks.end || this.oneLine) this.noTicks = { end: this.paragraphEnd(at), lengths: new Set() };
		if (this.noTicks.lengths.has(n)) return -1;
		const { text } = this;
		const { end } = this.noTicks;
		for (let i = text.indexOf("`", at + n); i >= 0 && i < end; ) {
			let j = i;
			while (text[j] === "`") j++;
			if (j - i === n) return j;
			i = text.indexOf("`", j);
		}
		this.noTicks.lengths.add(n);
		return -1;
	}

	/** The end of a comment, or -1 when nothing closes it. */
	private commentEnd(close: "%%" | "-->", from: number): number {
		if (this.noComment[close]) return -1;
		const i = this.text.indexOf(close, from);
		if (i < 0) this.noComment[close] = true;
		return i < 0 ? -1 : i + close.length;
	}

	/** Text from `at` to the end of its line. Code and comments may lead on into later lines. */
	private inline(at: number, end: number): void {
		const { text } = this;
		// most lines hold none of the characters that matter
		if (!/[[\]`%<]/.test(text.slice(at, end))) {
			this.pos = end + 1;
			return;
		}
		let i = at;
		const jump = (to: number) => {
			i = to;
			if (to > end) {
				this.table = false;
				end = this.lineEnd(to);
			}
		};
		while (i < end) {
			const ch = text[i];
			if (ch === "\\") i += 2;
			else if (ch === "`") {
				let n = 1;
				while (text[i + n] === "`") n++;
				const close = this.codeEnd(i, n);
				if (close < 0) i += n;
				else jump(close);
			} else if (ch === "%" && text[i + 1] === "%") {
				const close = this.commentEnd("%%", i + 2);
				if (close < 0) i += 2;
				else jump(close);
			} else if (ch === "<" && text.startsWith("<!--", i)) {
				const close = this.commentEnd("-->", i + 4);
				if (close < 0) i += 4;
				else jump(close);
			} else if (ch === "!" && text[i + 1] === "[" && text[i + 2] === "[") {
				const to = this.wikiEnd(i + 3);
				if (to < 0) i += 1;
				else {
					this.add(wikiLink(text.slice(i, to), i));
					i = to;
				}
			} else if (ch === "[") {
				this.open.push(i);
				i++;
			} else if (ch === "]") {
				const from = this.open.pop();
				const next = from === undefined || text[from - 1] !== "!" || text[i + 1] !== "(" || this.isEscaped(from - 1) ? -1 : this.image(from - 1, i);
				if (next < 0) i++;
				else jump(next);
			} else i++;
		}
		this.pos = Math.max(end + 1, i);
	}

	private isEscaped(at: number): boolean {
		let n = 0;
		while (this.text[at - 1 - n] === "\\") n++;
		return n % 2 === 1;
	}

	/** `at` is after `![[`. The position after `]]`, or -1. */
	private wikiEnd(at: number): number {
		const { text } = this;
		for (let i = at; i < text.length; i++) {
			const ch = text[i];
			if (ch === "]") return i > at && text[i + 1] === "]" ? i + 2 : -1;
			if (ch === "[" || ch === "\n") return -1;
		}
		return -1;
	}

	private add(link: ImageLink | null): void {
		if (!link) return;
		if (this.table) {
			// a `|` that is not escaped splits the cell: the link is there, but shows no picture
			link.shown = !/(^|[^\\])\|/.test(link.raw);
			link.escaped = true;
		}
		this.links.push(link);
	}

	/** `![` is at `from`, its `]` at `close` with a `(` after it. Returns the position after the link, or -1. */
	private image(from: number, close: number): number {
		const { text } = this;
		let i = this.space(close + 2);
		const urlFrom = i;
		if (text[i] === "<") {
			for (i++; text[i] !== ">"; i++) {
				if (i >= text.length || text[i] === "\n" || text[i] === "<") return -1;
				if (text[i] === "\\") i++;
			}
			i++;
		} else {
			let depth = 0;
			for (; i < text.length; i++) {
				const ch = text.charCodeAt(i);
				if (ch <= 32) break;
				if (ch === 92 /* \ */ && text.charCodeAt(i + 1) > 32) i++;
				else if (ch === 40 /* ( */ && ++depth > 32) return -1;
				else if (ch === 41 /* ) */ && --depth < 0) break;
			}
			if (depth > 0) return -1;
		}
		const urlTo = i;
		if (urlTo === urlFrom) return -1;
		i = this.space(i);
		let titleTo = urlTo;
		if (i > urlTo && text[i] && "\"'(".includes(text[i])) {
			const quote = text[i] === "(" ? ")" : text[i];
			for (i++; text[i] !== quote; i++) {
				if (i >= text.length || (text[i] === "\n" && this.blankAt(i + 1))) return -1;
				if (text[i] === "\\") i++;
			}
			titleTo = ++i;
			i = this.space(i);
		}
		if (text[i] !== ")") return -1;
		const link = mdLink(text.slice(from, i + 1), from, text.slice(from + 2, close), text.slice(urlFrom, urlTo), text.slice(urlTo, titleTo));
		// a picture inside another picture's alt text is not shown
		while (this.links.length && this.links[this.links.length - 1].from > from) this.links.pop();
		this.add(link);
		return i + 1;
	}

	/** After white space, with at most one line break in it. */
	private space(i: number): number {
		const { text } = this;
		let lines = 0;
		for (; ; i++) {
			const ch = text[i];
			if (ch === "\n") {
				if (++lines > 1) return i;
			} else if (ch !== " " && ch !== "\t" && ch !== "\r") return i;
		}
	}

	private blankAt(at: number): boolean {
		return !this.text.slice(at, this.lineEnd(at)).trim();
	}
}

/** The image links of a note, in order. */
export function findImageLinks(text: string): ImageLink[] {
	return text.includes("![") ? new NoteReader(text).read() : [];
}

/**
 * Plain alt text that other tools put in links (file names, "image", "Untitled"…)
 * is not shown as a caption, so images have no caption until the user adds one.
 */
export function isMeaningfulCaption(caption: string, target: string): boolean {
	const c = (caption || "").trim();
	if (!c) return false;
	if (isImagePath(c)) return false;
	const base = keyOf(target).replace(/\.[^.]+$/, "");
	if (base && c.toLowerCase() === base) return false;
	if (/^(image|img|pic|picture|photo|screenshot|untitled|alt|图片|图像|截图|插图|示意图)[\s_-]*\d*$/i.test(c)) return false;
	if (/^pasted[\s_-]?image/i.test(c)) return false;
	return true;
}

export function cleanCaption(caption: string): string {
	return caption
		.replace(/[\r\n]+/g, " ")
		.replace(/\[\[|\]\]/g, "")
		.replace(/[[\]]/g, "")
		// a backslash at the end would escape what follows it
		.replace(/[\s\\]+$/, "")
		.trim();
}

/** Can this address stand in `![](…)` without <…>? Not with spaces or unbalanced parentheses. */
function isPlainUrl(url: string): boolean {
	let depth = 0;
	for (const ch of url) {
		if (/\s/.test(ch)) return false;
		if (ch === "(") depth++;
		else if (ch === ")" && --depth < 0) return false;
	}
	return depth === 0;
}

/**
 * Write a link. `newTarget` replaces the image's path / URL (used after an edited image was
 * saved under a new name); alignment, caption and width are kept.
 */
export function serialize(link: ImageLink, meta: Meta, newTarget?: string): string {
	const sep = link.escaped ? "\\|" : "|";
	const segs: string[] = [];
	if (meta.align) segs.push(meta.align);
	// an unchanged caption is written back exactly as it was
	const caption = meta.caption === link.caption ? meta.caption : cleanCaption(meta.caption);
	const words = caption.split(/\\?\|/);
	if (words.join("")) {
		// A caption such as "left" or "2024" would be read back as the alignment or the width.
		// An empty segment before or after it keeps it a caption.
		if (!meta.align && isAlign(words[0])) segs.push("");
		segs.push(...words);
		if (meta.width == null && SIZE_RE.test(words[words.length - 1].trim())) segs.push("");
	}
	if (meta.width != null) {
		segs.push(meta.height != null ? `${meta.width}x${meta.height}` : `${meta.width}`);
	}
	if (link.kind === "wiki") {
		const linkpath = newTarget ?? link.linkpath;
		return `![[${linkpath}${segs.length ? sep + segs.join(sep) : ""}]]`;
	}
	let url = link.url;
	if (newTarget !== undefined) url = link.url.startsWith("<") || !isPlainUrl(newTarget) ? `<${newTarget}>` : newTarget;
	return `![${segs.join(sep)}](${url}${link.title})`;
}

/** The alt text a link gives its picture: everything after the target, except the size. */
export function altOf(link: ImageLink): string {
	const segs = (link.kind === "wiki" ? link.raw.slice(3, -2).split(/\\?\|/).slice(1) : altSegments(link)).map((s) => s.trim());
	if (segs.length && SIZE_RE.test(segs[segs.length - 1])) segs.pop();
	return segs.join("|");
}

function altSegments(link: ImageLink): string[] {
	const alt = link.raw.slice(2, link.raw.length - 1 - link.title.length - link.url.length).replace(/\]\(\s*$/, "");
	return alt ? alt.split(/\\?\|/) : [];
}

// ── finding a link again ───────────────────────────────────────────────

/** What is needed to find a link again after the note was edited. */
export interface Anchor {
	link: ImageLink;
	/** The text around it. */
	before: string;
	after: string;
	/** It is the n-th of `total` links with exactly this text. */
	nth: number;
	total: number;
}

const CONTEXT = 48;

export function anchorOf(text: string, link: ImageLink, links = findImageLinks(text)): Anchor {
	const same = links.filter((l) => l.raw === link.raw);
	return {
		link,
		before: text.slice(Math.max(0, link.from - CONTEXT), link.from),
		after: text.slice(link.to, link.to + CONTEXT),
		nth: Math.max(0, same.findIndex((l) => l.from === link.from)),
		total: same.length,
	};
}

/** How many characters around this link are still the same as around the anchor. */
function likeness(text: string, l: ImageLink, a: Anchor): number {
	let n = 0;
	let i = 1;
	while (i <= a.before.length && l.from - i >= 0 && text[l.from - i] === a.before[a.before.length - i]) i++;
	n += i - 1;
	i = 0;
	while (i < a.after.length && l.to + i < text.length && text[l.to + i] === a.after[i]) i++;
	return n + i;
}

/**
 * The anchored link in the note as it is now, or null when that cannot be told for certain: changing
 * nothing is better than changing the wrong picture.
 *
 * `position` is where the link should be when its place was followed through every edit.
 */
export function findAnchor(text: string, a: Anchor, position: number | null = null, links = findImageLinks(text)): ImageLink | null {
	const target = writtenTarget(a.link);
	const sameTarget = links.filter((l) => l.kind === a.link.kind && writtenTarget(l) === target);
	const at = position === null ? undefined : sameTarget.find((l) => l.from === position);
	if (at) return at;

	const same = sameTarget.filter((l) => l.raw === a.link.raw);
	// the only one of its kind, before and now
	if (same.length === 1 && a.total === 1) return same[0];
	const candidates = same.length ? same : sameTarget;
	if (!candidates.length) return null;
	if (!same.length && candidates.length === 1) return candidates[0]; // its caption or size was changed meanwhile

	const scored = candidates.map((l) => ({ l, n: likeness(text, l, a) })).sort((x, y) => y.n - x.n);
	const [best, second] = scored;
	if (best.n > 0 && (!second || best.n > second.n) && (best.n >= 8 || same.length === a.total)) return best.l;
	return same.length === a.total ? same[a.nth] : null;
}

/**
 * The edit that gives a link new properties (and target), or null if the result would not read back
 * as exactly that: a file name or address that Markdown can't hold must not break the note.
 */
export function planEdit(text: string, link: ImageLink, meta: Meta, newTarget?: string): { from: number; to: number; insert: string } | null {
	const insert = serialize(link, meta, newTarget);
	if (insert === link.raw) return { from: link.from, to: link.to, insert };
	const next = text.slice(0, link.from) + insert + text.slice(link.to);
	const again = findImageLinks(next);
	const now = again.find((l) => l.from === link.from);
	const ok =
		now?.raw === insert &&
		now.align === meta.align &&
		now.width === meta.width &&
		now.kind === link.kind &&
		writtenTarget(now) === (newTarget ?? writtenTarget(link)) &&
		again.length === findImageLinks(text).length;
	return ok ? { from: link.from, to: link.to, insert } : null;
}
