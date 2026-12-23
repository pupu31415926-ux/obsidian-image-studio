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
	return seg.toLowerCase();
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

type Range = [from: number, to: number];

const QUOTE_RE = /^(?:[ \t]{0,3}>[ \t]?)+/;
const FENCE_RE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}(?=[^`]*$)|~{3,})/;
const DELIMITER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function cellCount(row: string): number {
	return row.replace(/\\\|/g, "").trim().replace(/^\||\|$/g, "").split("|").length;
}

/**
 * One pass over the lines of a note: fenced code blocks (links in them don't render) and tables
 * (a `|` in a link must be written `\|` there, or it would split the cell). Both also inside quotes
 * and callouts.
 */
function blockRanges(text: string): { code: Range[]; tables: Range[] } {
	const code: Range[] = [];
	const tables: Range[] = [];
	let fence = null as { mark: string; from: number; quoted: boolean } | null;
	let prev = null as { line: string; from: number; quoted: boolean } | null;
	let tableFrom = -1;
	for (let from = 0; from <= text.length; ) {
		const nl = text.indexOf("\n", from);
		const end = nl < 0 ? text.length : nl;
		const raw = text.slice(from, end);
		const quote = raw.includes(">") ? QUOTE_RE.exec(raw) : null;
		const quoted = !!quote;
		const line = quote ? raw.slice(quote[0].length) : raw;
		if (fence && fence.quoted && !quoted) {
			// the quote ended, and the code block with it
			code.push([fence.from, from]);
			fence = null;
		}
		if (fence) {
			const body = (fence.quoted ? line : raw).trim();
			if (body.length >= fence.mark.length && body === fence.mark[0].repeat(body.length)) {
				code.push([fence.from, end]);
				fence = null;
			}
			prev = null;
		} else {
			const open = line.includes("```") || line.includes("~~~") ? FENCE_RE.exec(line) : null;
			if (tableFrom >= 0 && (open || !line.trim())) {
				tables.push([tableFrom, from]);
				tableFrom = -1;
			}
			if (open) fence = { mark: open[1], from, quoted };
			else if (
				tableFrom < 0 &&
				prev &&
				prev.quoted === quoted &&
				line.includes("|") &&
				prev.line.includes("|") &&
				DELIMITER_RE.test(line) &&
				cellCount(line) === cellCount(prev.line)
			) {
				tableFrom = prev.from;
			}
			prev = open ? null : { line, from, quoted };
		}
		from = end + 1;
	}
	if (fence) code.push([fence.from, text.length]);
	if (tableFrom >= 0) tables.push([tableFrom, text.length]);
	return { code, tables };
}

/** Is this offset inside `inline code` on its line? */
function inInlineCode(text: string, at: number): boolean {
	const start = text.lastIndexOf("\n", at - 1) + 1;
	const nl = text.indexOf("\n", at);
	const line = text.slice(start, nl < 0 ? text.length : nl);
	if (!line.includes("`")) return false;
	const span = /(`+)(?!`)(?:.*?[^`])\1(?!`)/g;
	let m: RegExpExecArray | null;
	while ((m = span.exec(line))) {
		if (at >= start + m.index && at < start + m.index + m[0].length) return true;
	}
	return false;
}

const WIKI_RE = /!\[\[([^[\]\n]+?)\]\]/g;
/** The alt text may hold balanced [brackets], the address balanced (parentheses), as in `photo (1).png`. */
const MD_RE =
	/!\[((?:\\.|\[[^[\]\n]*\]|[^\]\\\n])*)\]\(\s*(<[^>\n]*>|(?:\\.|[^\s()\\]|\((?:\\.|[^\s()\\]|\([^\s()]*\))*\))+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?)\s*\)/g;

/** The address of a Markdown link as it is meant: without <…> and backslash escapes. */
function plainUrl(url: string): string {
	return url.startsWith("<") ? url.replace(/^<|>$/g, "") : url.replace(/\\([()\\])/g, "$1");
}

/** The path or URL an image link is written with (no <…>, no #subpath). */
export function writtenTarget(link: ImageLink): string {
	return link.kind === "wiki" ? link.linkpath.split("#")[0].trim() : plainUrl(link.url);
}

export function findImageLinks(text: string): ImageLink[] {
	const found: ImageLink[] = [];
	if (!text.includes("![")) return found;
	let m: RegExpExecArray | null;

	WIKI_RE.lastIndex = 0;
	while ((m = WIKI_RE.exec(text))) {
		const inner = m[1];
		const parts = inner.split(/\\?\|/);
		const linkpath = parts[0];
		const target = linkpath.split("#")[0].trim();
		if (!isImagePath(target) && !hasNoExtension(target)) continue;
		found.push({
			kind: "wiki",
			raw: m[0],
			from: m.index,
			to: m.index + m[0].length,
			target,
			escaped: inner.includes("\\|"),
			linkpath,
			url: "",
			title: "",
			...parseSegments(parts.slice(1)),
		});
	}

	MD_RE.lastIndex = 0;
	while ((m = MD_RE.exec(text))) {
		const alt = m[1];
		const url = m[2];
		const clean = plainUrl(url);
		if (!isImagePath(clean) && !hasNoExtension(clean) && !/^(https?:|data:image\/)/i.test(clean)) continue;
		found.push({
			kind: "md",
			raw: m[0],
			from: m.index,
			to: m.index + m[0].length,
			target: clean,
			escaped: alt.includes("\\|"),
			linkpath: "",
			url,
			title: m[3] ?? "",
			...parseSegments(alt ? alt.split(/\\?\|/) : []),
		});
	}
	if (!found.length) return found;

	found.sort((a, b) => a.from - b.from);
	const { code, tables } = blockRanges(text);
	let c = 0;
	let b = 0;
	return found.filter((link) => {
		while (c < code.length && code[c][1] <= link.from) c++;
		if (c < code.length && link.from >= code[c][0]) return false;
		if (inInlineCode(text, link.from)) return false;
		while (b < tables.length && tables[b][1] <= link.from) b++;
		if (b < tables.length && link.from >= tables[b][0]) link.escaped = true;
		return true;
	});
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

/** Offsets [start, end) of a line range (inclusive lines) within text. */
export function lineRangeToOffsets(text: string, lineStart: number, lineEnd: number): [number, number] {
	let line = 0;
	let start = lineStart === 0 ? 0 : -1;
	let end = text.length;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) {
			line++;
			if (line === lineStart) start = i + 1;
			if (line === lineEnd + 1) {
				end = i;
				break;
			}
		}
	}
	if (start < 0) start = text.length;
	return [start, end];
}
