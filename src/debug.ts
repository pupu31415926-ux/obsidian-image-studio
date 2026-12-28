import { Platform, apiVersion } from "obsidian";
import { type ImageLink, serialize } from "./links";

/** Page structure and styles around an image, for telling apart what differs between Obsidian versions and themes. */
export function describeImage(img: HTMLImageElement, link: ImageLink | null, version: string, mode: string): string {
	const platform = Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : Platform.isMobile ? "mobile" : "?";
	const out = [
		`Image Studio ${version} · Obsidian API ${apiVersion ?? "?"} · ${platform}`,
		`mode: ${mode}${img.closest(".is-live-preview") ? " (live preview)" : ""}`,
		`link: ${link ? serialize(link, link) : "(not found)"}`,
		`meta: align=${link?.align ?? "-"} caption=${JSON.stringify(link?.caption ?? "")} width=${link?.width ?? "-"}`,
		"",
		"ancestors (img → root):",
	];
	let el: HTMLElement | null = img;
	for (let depth = 0; el && depth < 12; depth++) {
		const at: HTMLElement = el;
		const cs = getComputedStyle(at);
		const attrs = ["src", "alt", "width", "contenteditable"]
			.filter((a) => at.hasAttribute(a))
			.map((a) => `${a}="${(at.getAttribute(a) ?? "").slice(0, 40)}"`)
			.join(" ");
		const name = [at.tagName.toLowerCase(), ...Array.from(at.classList)].join(".");
		out.push(`  ${`${name} ${attrs}`.trim()}  {display:${cs.display}; width:${cs.width}; margin:${cs.margin}; position:${cs.position}}`);
		if (at.matches(".cm-content, .markdown-preview-sizer, .markdown-preview-view")) break;
		el = at.parentElement;
	}
	const host = img.closest(".image-embed, .nis-figure") ?? img.parentElement;
	if (host) {
		const html = host.outerHTML.replace(/(src|srcset)="([^"]{0,40})[^"]*"/g, '$1="$2…"').replace(/<svg[\s\S]*?<\/svg>/g, "<svg/>");
		out.push("", "host HTML:", html.slice(0, 2500));
	}
	return out.join("\n");
}
