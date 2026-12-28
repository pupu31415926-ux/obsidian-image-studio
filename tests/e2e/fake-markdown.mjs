/**
 * Renders notes the way Obsidian's Reading view does, on top of markdown-it. It shares no code with
 * the plugin, so it is an independent witness for which links are pictures and which are not.
 */
import MarkdownIt from "markdown-it";
const IMAGE = /\.(png|jpe?g|gif|bmp|svg|webp|avif)$/i;
const escapeHtml = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const blank = (s) => s.replace(/[^\n]/g, " ");

/** Obsidian's own syntax that produces no output, blanked so that offsets and lines stay the same. */
export function hideObsidianOnly(text) {
	const code = [];
	const front = /^---\n[\s\S]*?\n---(?=\n|$)/.exec(text);
	let out = front ? blank(front[0]) + text.slice(front[0].length) : text;
	// keep code as it is: %% and $$ mean nothing there
	out = out.replace(/^([ \t>]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t>]*\2[`~]*[ \t]*(?=\n|$)|$)/gm, (m) => `\ue000${code.push(m) - 1}\ue001`);
	// characters that take up room but are not white space, unless nothing else is on the line
	const hide = (m) => m.replace(/[^\n]/g, "\u2060");
	out = out.replace(/%%[\s\S]*?%%/g, hide).replace(/\$\$[\s\S]*?\$\$/g, hide).replace(/^[ \t]*\u2060[\u2060 \t]*$/gm, blank);
	return out.replace(/\ue000(\d+)\ue001/g, (_, i) => code[Number(i)]);
}

export function sizeOf(segments) {
	const m = segments.length ? /^(\d+)(?:x(\d+))?$/.exec(segments[segments.length - 1].trim()) : null;
	return { alt: (m ? segments.slice(0, -1) : segments).join("|"), width: m?.[1] ?? null, height: m?.[2] ?? null };
}

const isRemote = (t) => /^(https?|data|blob):/i.test(t);
export const resource = (t) => {
	if (isRemote(t))
		return t;
	let p = t.split("#")[0];
	try {
		p = decodeURIComponent(p);
	}
	catch { /* as written */ }
	return `/vault/${p.split("/").map(encodeURIComponent).join("/")}`;
};

/** An image as Obsidian's Reading view builds it: a container for vault images, a bare <img> for online ones. */
export function imageHtml(target, segments, wiki) {
	const { alt, width, height } = sizeOf(segments);
	const size = (width ? ` width="${width}"` : "") + (height ? ` height="${height}"` : "");
	if (!wiki && isRemote(target))
		return `<img alt="${escapeHtml(alt)}" src="${escapeHtml(target)}"${size} referrerpolicy="no-referrer">`;
	return (`<span alt="${escapeHtml(alt || target)}"${size} src="${escapeHtml(target)}" class="internal-embed media-embed image-embed is-loaded">` +
		`<img alt="${escapeHtml(alt || target)}"${size} src="${escapeHtml(resource(target))}"></span>`);
}

const md = new MarkdownIt({ html: true, breaks: true, linkify: false });
md.validateLink = () => true;
md.normalizeLink = (u) => u;
md.inline.ruler.before("image", "wiki_embed", (state, silent) => {
	const m = /^!\[\[([^[\]\n]+)\]\]/.exec(state.src.slice(state.pos));
	if (!m)
		return false;
	if (!silent)
		state.push("wiki_embed", "", 0).content = m[1];
	state.pos += m[0].length;
	return true;
});
md.renderer.rules.wiki_embed = (tokens, i) => {
	const [target, ...rest] = tokens[i].content.split("|");
	if (IMAGE.test(target.split("#")[0].trim()))
		return imageHtml(target.trim(), rest, true);
	return `<span alt="${escapeHtml(target)}" src="${escapeHtml(target)}" class="internal-embed markdown-embed inline-embed"></span>`;
};
md.renderer.rules.image = (tokens, i) => {
	const alt = tokens[i].children?.map((c) => (c.type === "softbreak" || c.type === "hardbreak" ? "\n" : c.content)).join("") ?? "";
	return imageHtml(tokens[i].attrGet("src"), alt ? alt.split("|") : [], false);
};

/** Top-level blocks with their lines, like the sections Obsidian renders one by one. */
export function sections(source) {
	const tokens = md.parse(hideObsidianOnly(source), {});
	const out = [];
	for (let i = 0; i < tokens.length;) {
		let j = i + 1;
		if (tokens[i].nesting === 1)
			while (j < tokens.length && !(tokens[j].level === 0 && tokens[j].nesting === -1))
				j++;
		else
			j--;
		const [a, z] = tokens[i].map ?? [0, 1];
		out.push({ html: md.renderer.render(tokens.slice(i, j + 1), md.options, {}), lineStart: a, lineEnd: z - 1 });
		i = j + 1;
	}
	return out;
}

/** Every picture the note shows, in order: [address as written, alt text with its segments]. */
export function picturesShown(source) {
	const out = [];
	const walk = (tokens) => {
		for (const tk of tokens) {
			if (tk.type === "wiki_embed")
				out.push(tk.content.split("|")[0].trim());
			else if (tk.type === "image")
				out.push(tk.attrGet("src"));
			else if (tk.children)
				walk(tk.children);
		}
	};
	walk(md.parse(hideObsidianOnly(source), {}));
	return out;
}
