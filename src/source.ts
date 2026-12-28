import type { EditorView } from "@codemirror/view";
import { App, MarkdownPostProcessorContext, MarkdownView, TFile } from "obsidian";
import { type ImageLink, type Meta, altOf, findImageLinks, keyOf, keysMatch, stemOf } from "./links";
import { TurnCache } from "./turn";
import { LinkRef, cmOf } from "./write";

/** A note's text and the image links in it. */
interface NoteLinks {
	text: string;
	links: ImageLink[];
}

/** The part of a note that a rendered section was made from. */
interface SectionSource {
	path: string;
	note: NoteLinks;
	/** The links on the section's own lines. */
	links: ImageLink[];
}

/** An image's link, and the text of the note it was found in. */
export interface Located {
	path: string;
	text: string;
	link: ImageLink;
	/** The tab whose editor shows the image (Live Preview). */
	view: MarkdownView | null;
}

/** Notes whose links are kept in memory (embeds and dialogs that render a note without telling its lines). */
const FILE_CACHE_SIZE = 20;

const sectionSources = new WeakMap<HTMLElement, SectionSource>();
let lastNote: (NoteLinks & { lines: number[] }) | null = null;

/**
 * A note is rendered section by section, each time with the whole text, so the links of the last text
 * are kept: the note is read once, not once per section.
 */
function readNote(text: string): NoteLinks & { lines: number[] } {
	if (lastNote?.text === text) return lastNote;
	const links = findImageLinks(text);
	const lines: number[] = [];
	let line = 0;
	let at = 0;
	for (const l of links) {
		for (let nl = text.indexOf("\n", at); nl >= 0 && nl < l.from; nl = text.indexOf("\n", at)) {
			line++;
			at = nl + 1;
		}
		lines.push(line);
	}
	return (lastNote = { text, links, lines });
}

/**
 * Remember what a rendered section was made from, while Obsidian still tells. Returns whether the
 * section has image links (undefined: unknown).
 */
export function rememberSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): boolean | undefined {
	el.dataset.nisPath = ctx.sourcePath;
	const info = ctx.getSectionInfo(el);
	if (!info) return undefined;
	const note = readNote(info.text);
	const links = note.links.filter((_, i) => note.lines[i] >= info.lineStart && note.lines[i] <= info.lineEnd);
	sectionSources.set(el, { path: ctx.sourcePath, note, links });
	return links.length > 0;
}

/** Address of a picture as written in its link (Obsidian keeps it on the container). */
function addressOf(img: HTMLImageElement): string {
	return img.closest(".internal-embed")?.getAttribute("src") || img.getAttribute("src") || "";
}

/** The alt text Obsidian gave a picture, "" when it only repeats the file name. */
function altShown(img: HTMLImageElement): string {
	const alt = (img.closest(".internal-embed") ?? img).getAttribute("alt") ?? "";
	return alt && keyOf(alt) !== keyOf(addressOf(img)) ? alt : "";
}

/** Items by the stem of their key. */
function byStem<T>(items: readonly T[], keyFor: (item: T) => string): Map<string, Array<{ item: T; key: string }>> {
	const out = new Map<string, Array<{ item: T; key: string }>>();
	for (const item of items) {
		const key = keyFor(item);
		const stem = stemOf(key);
		const group = out.get(stem);
		if (group) group.push({ item, key });
		else out.set(stem, [{ item, key }]);
	}
	return out;
}

/** The pictures shown for one piece of a note, side by side with the links written there. */
class Pairing {
	private pictures: Map<string, Array<{ item: HTMLImageElement; key: string }>>;
	private links: Map<string, Array<{ item: ImageLink; key: string }>>;
	private settled = new Map<string, Map<HTMLImageElement, ImageLink> | null>();

	constructor(container: Element, links: readonly ImageLink[]) {
		this.pictures = byStem(picturesIn(container), (img) => keyOf(addressOf(img)));
		this.links = byStem(links.filter((l) => l.shown !== false), (l) => keyOf(l.target));
	}

	/** Which link does a picture show? null when it can't be told. */
	linkOf(img: HTMLImageElement): ImageLink | null {
		const key = keyOf(addressOf(img));
		if (!key) return null;
		const pairs = this.pair(key) ?? this.pair(key, altShown(img));
		return pairs?.get(img) ?? null;
	}

	/**
	 * The n-th picture with this address shows the n-th link with it. If there are more of one than of
	 * the other (another plugin may have added a picture, or a link may not have been rendered), go by
	 * the alt text too, and give up if that doesn't settle it: better no answer than the wrong link.
	 */
	private pair(key: string, alt?: string): Map<HTMLImageElement, ImageLink> | null {
		const id = alt === undefined ? key : `${key}\n${alt}`;
		let pairs = this.settled.get(id);
		if (pairs === undefined) {
			const stem = stemOf(key);
			const fits = (e: { key: string }) => keysMatch(e.key, key);
			let imgs = (this.pictures.get(stem) ?? []).filter(fits).map((e) => e.item);
			let own = (this.links.get(stem) ?? []).filter(fits).map((e) => e.item);
			if (alt !== undefined) {
				imgs = imgs.filter((i) => altShown(i) === alt);
				own = own.filter((l) => {
					const a = altOf(l);
					return (a && keyOf(a) !== key ? a : "") === alt;
				});
			}
			pairs = imgs.length === own.length ? new Map(imgs.map((img, i) => [img, own[i]])) : null;
			this.settled.set(id, pairs);
		}
		return pairs;
	}
}

/** The pictures of a container, without those of notes embedded in it. */
function picturesIn(container: Element): HTMLImageElement[] {
	const embed = container.closest(".markdown-embed");
	return Array.from(container.querySelectorAll("img")).filter((i) => !i.classList.contains("cm-widgetBuffer") && !i.closest(".nis-ui") && i.closest(".markdown-embed") === embed);
}

export class SourceResolver {
	private docCache = new WeakMap<object, { links: ImageLink[]; keys: string[] }>();
	private fileCache = new Map<string, NoteLinks & { mtime: number }>();
	private pairings = new TurnCache<Element, Pairing>();

	constructor(private app: App) {}

	invalidate(path: string): void {
		this.fileCache.delete(path);
	}

	findView(el: Element): MarkdownView | null {
		const tab = el.closest(".workspace-leaf-content");
		if (!tab) return null;
		for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
			if (view instanceof MarkdownView && (view.containerEl === tab || view.containerEl.contains(el))) return view;
		}
		return null;
	}

	/** The Live Preview editor an image is shown in, or null (Reading view, embedded notes…). */
	private liveEditor(img: HTMLImageElement): { view: MarkdownView; cm: EditorView } | null {
		if (!img.closest(".cm-content") || img.closest(".markdown-embed")) return null;
		const view = this.findView(img);
		const cm = view?.getMode() === "source" ? cmOf(view) : null;
		return view && cm ? { view, cm } : null;
	}

	private linksOf(doc: object & { toString(): string }): { links: ImageLink[]; keys: string[] } {
		let known = this.docCache.get(doc);
		if (!known) {
			const links = findImageLinks(doc.toString());
			known = { links, keys: links.map((l) => keyOf(l.target)) };
			this.docCache.set(doc, known);
		}
		return known;
	}

	/** The link behind an image in a Live Preview editor, with its offsets in the document. */
	linkInEditor(img: HTMLImageElement): ImageLink | null {
		const live = this.liveEditor(img);
		return live ? this.pickInEditor(img, live.cm) : null;
	}

	private pickInEditor(img: HTMLImageElement, cm: EditorView): ImageLink | null {
		const { links, keys } = this.linksOf(cm.state.doc);
		try {
			// tables and callouts are one widget with several pictures in it
			const block = img.closest<HTMLElement>(".cm-embed-block:not(.image-embed)");
			if (block && cm.contentDOM.contains(block)) {
				const pairing = this.pairings.get(block, () => {
					const { from, to } = cm.lineBlockAt(cm.posAtDOM(block));
					return new Pairing(block, links.filter((l) => l.from >= from && l.to <= to));
				});
				return pairing.linkOf(img);
			}
			const key = keyOf(addressOf(img));
			const pos = cm.posAtDOM(img.closest(".internal-embed") ?? img);
			let best: ImageLink | null = null;
			let bestD = Infinity;
			for (let i = 0; i < links.length; i++) {
				const l = links[i];
				if (!keysMatch(keys[i], key)) continue;
				const d = pos >= l.from && pos <= l.to ? 0 : Math.min(Math.abs(pos - l.from), Math.abs(pos - l.to));
				if (d < bestD) {
					bestD = d;
					best = l;
				}
			}
			return best;
		} catch {
			return null; // no longer part of the editor
		}
	}

	/**
	 * Find an image's link at once. undefined: not without reading the note's file (see `locate`).
	 */
	locateNow(img: HTMLImageElement): Located | null | undefined {
		const live = this.liveEditor(img);
		if (live) {
			const link = this.pickInEditor(img, live.cm);
			return link && live.view.file ? { path: live.view.file.path, text: live.cm.state.doc.toString(), link, view: live.view } : null;
		}
		const source = this.sectionOf(img);
		if (!source) return this.sourcePathOf(img) ? undefined : null;
		const link = this.linkIn(source, img);
		return link && { path: source.path, text: source.note.text, link, view: null };
	}

	/** The rendered section an image is in, with what it was made from. */
	private sectionOf(img: HTMLImageElement): (SectionSource & { el: HTMLElement }) | null {
		const el = img.closest<HTMLElement>("[data-nis-path]");
		const source = el ? sectionSources.get(el) : undefined;
		return el && source ? { ...source, path: el.dataset.nisPath ?? source.path, el } : null;
	}

	/** A note was renamed or moved: what is already rendered from it stays on the page. */
	renamed(doc: Document, from: string, to: string): void {
		doc.querySelectorAll<HTMLElement>("[data-nis-path]").forEach((el) => {
			if (el.dataset.nisPath === from) el.dataset.nisPath = to;
		});
	}

	private linkIn(source: SectionSource & { el: HTMLElement }, img: HTMLImageElement): ImageLink | null {
		return this.pairings.get(source.el, () => new Pairing(source.el, source.links)).linkOf(img);
	}

	/** The link behind an image, or null; undefined when only `read` can tell. Cheap enough for every image. */
	readNow(img: HTMLImageElement): ImageLink | null | undefined {
		const live = this.liveEditor(img);
		if (live) return this.pickInEditor(img, live.cm);
		const source = this.sectionOf(img);
		if (source) return this.linkIn(source, img);
		return this.sourcePathOf(img) ? undefined : null;
	}

	/** Find an image's link, reading the note's file if need be. */
	async locate(img: HTMLImageElement): Promise<Located | null> {
		const now = this.locateNow(img);
		if (now !== undefined) return now;
		const path = this.sourcePathOf(img);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return null;
		const { text, links } = await this.fileLinks(file);
		// count within the rendered document (a tab also holds the hidden editor)
		const container =
			img.closest(".markdown-embed-content, .markdown-embed") ?? img.closest(".markdown-preview-view, .markdown-rendered") ?? img.closest("[data-nis-path]");
		const link = container ? this.pairings.get(container, () => new Pairing(container, links)).linkOf(img) : null;
		return link && { path, text, link, view: null };
	}

	private async fileLinks(file: TFile): Promise<NoteLinks> {
		const hit = this.fileCache.get(file.path);
		if (hit && hit.mtime === file.stat.mtime) return hit;
		this.fileCache.delete(file.path);
		const text = await this.app.vault.cachedRead(file);
		const entry = { mtime: file.stat.mtime, text, links: findImageLinks(text) };
		this.fileCache.set(file.path, entry);
		// drop the oldest, so a long session doesn't keep every note it showed
		if (this.fileCache.size > FILE_CACHE_SIZE) this.fileCache.delete(this.fileCache.keys().next().value as string);
		return entry;
	}

	/** Read the source link behind a rendered image. */
	async read(img: HTMLImageElement): Promise<ImageLink | null> {
		const now = this.readNow(img);
		return now === undefined ? (await this.locate(img))?.link ?? null : now;
	}

	/** Hold on to an image's link, to change it now or later. Call `release` when done. */
	async hold(img: HTMLImageElement): Promise<LinkRef | null> {
		const at = await this.locate(img);
		return at && new LinkRef(this.app, at.path, at.text, at.link, at.view);
	}

	/** Change the link behind a rendered image. Returns false when it can't be found for certain. */
	async update(img: HTMLImageElement, change: (meta: Meta, link: ImageLink) => Meta, newTarget?: string): Promise<boolean> {
		const ref = await this.hold(img);
		if (!ref) return false;
		try {
			return await ref.write(change, newTarget);
		} finally {
			ref.release();
		}
	}

	/** File the image belongs to (for resolving links, and for "open in new tab"). */
	sourcePathOf(img: HTMLImageElement): string {
		const stamp = img.closest<HTMLElement>("[data-nis-path]");
		if (stamp?.dataset.nisPath) return stamp.dataset.nisPath;
		// a note embedded in another one, without a stamp: not known
		return img.closest(".markdown-embed") ? "" : this.findView(img)?.file?.path ?? "";
	}
}
