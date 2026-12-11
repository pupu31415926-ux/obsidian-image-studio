import { App, MarkdownPostProcessorContext, MarkdownView, TFile } from "obsidian";
import { ImageLink, Meta, findImageLinks, keyOf, keysMatch, lineRangeToOffsets, serialize } from "./links";

/** The bits of CodeMirror's EditorView we use (Obsidian exposes it as editor.cm). */
interface CMView {
	posAtDOM(node: Node, offset?: number): number;
	state: { doc: object & { toString(): string } };
}

type Pick = (links: ImageLink[], text: string) => ImageLink | undefined;

interface Target {
	kind: "editor" | "file";
	view: MarkdownView | null;
	file: TFile | null;
	cm: CMView | null;
	pick: Pick;
}

/** Elements stamped by our post-processor → their render context (reading mode / transclusions). */
export const sectionContexts = new WeakMap<HTMLElement, MarkdownPostProcessorContext>();
/** Image links inside a rendered section's own source lines (captured when the section is rendered). */
export const sectionLinks = new WeakMap<HTMLElement, ImageLink[]>();

export function imageKey(img: HTMLImageElement): string {
	const embed = img.closest(".internal-embed");
	const src = embed?.getAttribute("src") || img.getAttribute("src") || "";
	return keyOf(src);
}

function sameKeyIndex(container: Element, img: HTMLImageElement, key: string): number {
	const imgs = Array.from(container.querySelectorAll("img")).filter((i) => keysMatch(imageKey(i), key));
	return Math.max(0, imgs.indexOf(img));
}

function safePos(cm: CMView, node: Node): number | null {
	try {
		return cm.posAtDOM(node);
	} catch {
		return null;
	}
}

export class SourceResolver {
	private docCache = new WeakMap<object, ImageLink[]>();
	private fileCache = new Map<string, { mtime: number; text: string; links: ImageLink[] }>();

	constructor(private app: App) {}

	invalidate(path: string): void {
		this.fileCache.delete(path);
	}

	findView(el: Element): MarkdownView | null {
		for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
			const v = leaf.view;
			if (v instanceof MarkdownView && v.containerEl.contains(el)) return v;
		}
		return null;
	}

	/** Version token for an image's source; changes whenever its source text may have changed. */
	versionOf(img: HTMLImageElement): object | string | null {
		const t = this.resolve(img);
		if (!t) return null;
		if (t.kind === "editor" && t.cm) return t.cm.state.doc;
		if (t.file) return `${t.file.path}:${t.file.stat.mtime}`;
		return null;
	}

	private resolve(img: HTMLImageElement): Target | null {
		const key = imageKey(img);
		if (!key) return null;
		const view = this.findView(img);
		const transclusion = img.closest(".markdown-embed");
		const stamp = img.closest<HTMLElement>("[data-nis-path]");

		// Live Preview: edit through the editor so undo works.
		if (view && view.getMode() === "source" && !transclusion && img.closest(".cm-content")) {
			// Obsidian's Editor wraps a CodeMirror 6 EditorView, exposed (undocumented) as `editor.cm`.
			const cm = (view.editor as unknown as { cm?: CMView }).cm;
			if (cm) {
				const embed = img.closest(".internal-embed") ?? img;
				const block = img.closest(".cm-embed-block");
				const pos = safePos(cm, embed) ?? 0;
				const nearest: Pick = (links) => {
					let best: ImageLink | undefined;
					let bestD = Infinity;
					for (const l of links) {
						if (!keysMatch(keyOf(l.target), key)) continue;
						const d = pos >= l.from && pos <= l.to ? 0 : Math.min(Math.abs(pos - l.from), Math.abs(pos - l.to));
						if (d < bestD) {
							bestD = d;
							best = l;
						}
					}
					return best;
				};
				let pick = nearest;
				if (block) {
					const start = safePos(cm, block);
					const idx = sameKeyIndex(block, img, key);
					if (start != null) {
						pick = (links, text) => {
							const c = links.filter((l) => keysMatch(keyOf(l.target), key) && l.from >= start - 1);
							return c[idx] ?? nearest(links, text);
						};
					}
				}
				return { kind: "editor", view, file: view.file, cm, pick };
			}
		}

		// Reading view / transcluded notes: edit the file.
		const path = stamp?.dataset.nisPath ?? (transclusion ? null : view?.file?.path ?? null);
		if (!path) return null;
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return null;

		const ctx = stamp ? sectionContexts.get(stamp) : undefined;
		const info = stamp && ctx ? ctx.getSectionInfo(stamp) : null;
		if (stamp && info) {
			const idx = sameKeyIndex(stamp, img, key);
			const { lineStart, lineEnd } = info;
			return {
				kind: "file",
				view,
				file,
				cm: null,
				pick: (links, text) => {
					const [a, b] = lineRangeToOffsets(text, lineStart, lineEnd);
					const c = links.filter((l) => keysMatch(keyOf(l.target), key) && l.from >= a && l.to <= b);
					return c[Math.min(idx, c.length - 1)];
				},
			};
		}
		// Count only within the rendered document (a view's contentEl also holds the hidden editor DOM).
		const container: Element | null =
			transclusion?.querySelector(".markdown-embed-content") ??
			transclusion ??
			img.closest(".markdown-preview-view, .markdown-rendered") ??
			stamp;
		const idx = container ? sameKeyIndex(container, img, key) : 0;
		return {
			kind: "file",
			view,
			file,
			cm: null,
			pick: (links) => {
				const c = links.filter((l) => keysMatch(keyOf(l.target), key));
				return c[Math.min(idx, c.length - 1)];
			},
		};
	}

	private async fileLinks(file: TFile): Promise<{ text: string; links: ImageLink[] }> {
		const hit = this.fileCache.get(file.path);
		if (hit && hit.mtime === file.stat.mtime) return hit;
		const text = await this.app.vault.cachedRead(file);
		const entry = { mtime: file.stat.mtime, text, links: findImageLinks(text) };
		this.fileCache.set(file.path, entry);
		return entry;
	}

	/**
	 * Synchronous lookup for rendered sections (reading view, PDF export, embeds): uses the section's
	 * own source captured at render time. Returns undefined when that isn't available.
	 */
	readRendered(img: HTMLImageElement): ImageLink | null | undefined {
		if (img.closest(".cm-content") && !img.closest(".markdown-rendered")) return undefined;
		const stamp = img.closest<HTMLElement>("[data-nis-path]");
		const links = stamp ? sectionLinks.get(stamp) : undefined;
		if (!stamp || !links) return undefined;
		const key = imageKey(img);
		const c = links.filter((l) => keysMatch(keyOf(l.target), key));
		if (!c.length) return null;
		return c[Math.min(sameKeyIndex(stamp, img, key), c.length - 1)];
	}

	/** Read the source link behind a rendered image. */
	async read(img: HTMLImageElement): Promise<ImageLink | null> {
		const quick = this.readRendered(img);
		if (quick !== undefined) return quick;
		const t = this.resolve(img);
		if (!t) return null;
		if (t.kind === "editor" && t.cm) {
			const doc = t.cm.state.doc as object;
			let links = this.docCache.get(doc);
			const text = t.cm.state.doc.toString();
			if (!links) {
				links = findImageLinks(text);
				this.docCache.set(doc, links);
			}
			return t.pick(links, text) ?? null;
		}
		if (t.file) {
			const { text, links } = await this.fileLinks(t.file);
			return t.pick(links, text) ?? null;
		}
		return null;
	}

	/** Rewrite the source link behind a rendered image. Returns the new link text, or null on failure. */
	async update(
		img: HTMLImageElement,
		change: (meta: Meta, link: ImageLink) => Meta,
		newTarget?: string,
	): Promise<string | null> {
		const t = this.resolve(img);
		if (!t) return null;

		if (t.kind === "editor" && t.view) {
			const editor = t.view.editor;
			const text = editor.getValue();
			const link = t.pick(findImageLinks(text), text);
			if (!link) return null;
			const next = serialize(link, change({ ...link }, link), newTarget);
			if (next !== text.slice(link.from, link.to)) {
				editor.replaceRange(next, editor.offsetToPos(link.from), editor.offsetToPos(link.to));
			}
			return next;
		}

		if (t.file) {
			let result: string | null = null;
			await this.app.vault.process(t.file, (data) => {
				const link = t.pick(findImageLinks(data), data);
				if (!link) return data;
				result = serialize(link, change({ ...link }, link), newTarget);
				return data.slice(0, link.from) + result + data.slice(link.to);
			});
			this.invalidate(t.file.path);
			return result;
		}
		return null;
	}

	/** File the image belongs to (for "open in new tab" link resolution). */
	sourcePathOf(img: HTMLImageElement): string {
		const stamp = img.closest<HTMLElement>("[data-nis-path]");
		return stamp?.dataset.nisPath ?? this.findView(img)?.file?.path ?? "";
	}
}
