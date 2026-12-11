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
 * – anything in between is the caption.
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
	/** Inside a table: segments are separated by `\|`. */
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
	const seg = s.split(/[\\/]/).pop() ?? s;
	return seg.toLowerCase();
}

export function parseSegments(segments: string[]): Meta {
	const s = segments.map((x) => x.trim());
	let width: number | null = null;
	let height: number | null = null;
	if (s.length) {
		const m = /^(\d+)(?:\s*x\s*(\d+))?$/i.exec(s[s.length - 1]);
		if (m) {
			width = parseInt(m[1], 10);
			height = m[2] ? parseInt(m[2], 10) : null;
			s.pop();
		}
	}
	let align: Align | null = null;
	if (s.length && (ALIGNS as readonly string[]).includes(s[0].toLowerCase())) {
		align = s.shift()!.toLowerCase() as Align;
	}
	const caption = s.filter((x) => x !== "").join("|");
	return { align, caption, width, height };
}

/** Ranges of fenced code blocks and inline code, where links don't render. */
function codeRanges(text: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = [];
	const fence = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm;
	let m: RegExpExecArray | null;
	while ((m = fence.exec(text))) {
		ranges.push([m.index, m.index + m[0].length]);
		if (m[0].length === 0) fence.lastIndex++;
	}
	const inline = /`[^`\n]+`/g;
	while ((m = inline.exec(text))) {
		const a = m.index;
		if (!ranges.some(([x, y]) => a >= x && a < y)) ranges.push([a, a + m[0].length]);
	}
	return ranges;
}

const WIKI_RE = /!\[\[([^[\]\n]+?)\]\]/g;
const MD_RE = /!\[((?:\\.|[^\]\\\n])*)\]\(\s*(<[^>\n]*>|[^\s)]+)((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?)\s*\)/g;

export function findImageLinks(text: string): ImageLink[] {
	const out: ImageLink[] = [];
	const code = codeRanges(text);
	const inCode = (i: number) => code.some(([a, b]) => i >= a && i < b);
	let m: RegExpExecArray | null;

	WIKI_RE.lastIndex = 0;
	while ((m = WIKI_RE.exec(text))) {
		if (inCode(m.index)) continue;
		const inner = m[1];
		const escaped = inner.includes("\\|");
		const parts = inner.split(escaped ? "\\|" : "|");
		const linkpath = parts[0];
		const target = linkpath.split("#")[0].trim();
		if (!isImagePath(target) && !hasNoExtension(target)) continue;
		out.push({
			kind: "wiki",
			raw: m[0],
			from: m.index,
			to: m.index + m[0].length,
			target,
			escaped,
			linkpath,
			url: "",
			title: "",
			...parseSegments(parts.slice(1)),
		});
	}

	MD_RE.lastIndex = 0;
	while ((m = MD_RE.exec(text))) {
		if (inCode(m.index)) continue;
		const alt = m[1];
		const url = m[2];
		const clean = url.startsWith("<") ? url.slice(1, -1) : url;
		if (!isImagePath(clean) && !hasNoExtension(clean) && !/^(https?:|data:image\/)/i.test(clean)) continue;
		const escaped = alt.includes("\\|");
		const segs = alt ? alt.split(escaped ? "\\|" : "|") : [];
		out.push({
			kind: "md",
			raw: m[0],
			from: m.index,
			to: m.index + m[0].length,
			target: clean,
			escaped,
			linkpath: "",
			url,
			title: m[3] ?? "",
			...parseSegments(segs),
		});
	}

	return out.sort((a, b) => a.from - b.from);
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
		.trim();
}

/**
 * Write a link. `newTarget` replaces the image's path / URL (used after an edited image was
 * saved under a new name); alignment, caption and width are kept.
 */
export function serialize(link: ImageLink, meta: Meta, newTarget?: string): string {
	const sep = link.escaped ? "\\|" : "|";
	const segs: string[] = [];
	if (meta.align) segs.push(meta.align);
	const cap = cleanCaption(meta.caption).replace(/\\?\|/g, sep);
	if (cap) segs.push(cap);
	if (meta.width != null) {
		segs.push(meta.height != null ? `${meta.width}x${meta.height}` : `${meta.width}`);
	}
	if (link.kind === "wiki") {
		const linkpath = newTarget ?? link.linkpath;
		return `![[${linkpath}${segs.length ? sep + segs.join(sep) : ""}]]`;
	}
	let url = link.url;
	if (newTarget !== undefined) url = link.url.startsWith("<") || /\s/.test(newTarget) ? `<${newTarget}>` : newTarget;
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
