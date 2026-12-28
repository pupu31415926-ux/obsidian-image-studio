import { MarkdownView, Notice, Platform } from "obsidian";
import { describeImage } from "./debug";
import { type SizeInfo, askCaption, askSize } from "./dialogs";
import {
	type EditedImage,
	type ExportOptions,
	type LoadedPicture,
	copyCanvas,
	copyPicture,
	decodePicture,
	downloadUrl,
	drawToCanvas,
	editedName,
	isPicture,
	isRemote,
	loadPicture,
	outputFormat,
	saveAsAttachment,
	saveBeside,
	vaultFileOf,
} from "./edit-image";
import { ImageEditorModal, type SaveHandler, SaveProblem } from "./editor";
import { release } from "./canvas/paint";
import { t } from "./i18n";
import type { ViewerPicture } from "./lightbox";
import { type ImageLink, type Meta, findImageLinks, isMeaningfulCaption, serialize } from "./links";
import type ImageStudioPlugin from "./main";
import { RequestError, download } from "./request";
import { uploadWithPicGo } from "./upload";
import type { LinkRef } from "./write";

const captionIn = (link: ImageLink): string => (isMeaningfulCaption(link.caption, link.target) ? link.caption : "");

/** What can be done with a picture: the actions behind the toolbar, the menu and the commands. */
export class Pictures {
	constructor(private plugin: ImageStudioPlugin) {}

	private get app() {
		return this.plugin.app;
	}

	// ── the link ───────────────────────────────────────────────────────

	/** Change an image's link. Tells the user, and returns false, when the link can't be found for certain. */
	async updateImage(img: HTMLImageElement, change: (meta: Meta, link: ImageLink) => Meta, newTarget?: string): Promise<boolean> {
		if (await this.plugin.resolver.update(img, change, newTarget)) return true;
		new Notice(t("notFound"));
		return false;
	}

	/** The link of an image, held for something that takes time. */
	private async hold(img: HTMLImageElement): Promise<LinkRef | null> {
		const ref = await this.plugin.resolver.hold(img);
		if (!ref) new Notice(t("notFound"));
		return ref;
	}

	/** Ask for a caption and write it to a held link. Returns the new caption, or null if nothing changed. */
	async captionLink(ref: LinkRef): Promise<string | null> {
		try {
			const caption = await askCaption(this.app, captionIn(ref.link));
			if (caption === null) return null;
			if (await ref.write((m) => ({ ...m, caption }))) return caption;
			new Notice(t("notFound"));
			return null;
		} finally {
			ref.release();
		}
	}

	async editCaption(img: HTMLImageElement): Promise<void> {
		const ref = await this.hold(img);
		const caption = ref && (await this.captionLink(ref));
		if (caption !== null) this.plugin.decorator.applyOptimistic(img, { caption });
	}

	async copyEmbed(img: HTMLImageElement): Promise<void> {
		const link = await this.plugin.resolver.read(img);
		if (link) await this.copyText(img.ownerDocument, serialize(link, link), t("linkCopied"));
		else new Notice(t("notFound"));
	}

	private async copyText(doc: Document, text: string, done: string): Promise<void> {
		try {
			await (doc.defaultView ?? window).navigator.clipboard.writeText(text);
			new Notice(done);
		} catch {
			new Notice(t("copyFailed"));
		}
	}

	// ── size ───────────────────────────────────────────────────────────

	/** Width available for an image where it stands. */
	maxWidthFor(img: HTMLImageElement): number {
		const c = img.closest<HTMLElement>(
			"td, th, .callout-content, .markdown-embed-content, .cm-line, .markdown-preview-sizer, .cm-content, .markdown-preview-view",
		);
		if (!c) return img.getBoundingClientRect().width;
		const cs = getComputedStyle(c);
		const w = c.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0");
		return Math.max(this.plugin.settings.minWidth, Math.floor(w));
	}

	/**
	 * Commit a new width: display it at once, then write it to the link. It is shown the way Obsidian
	 * does (the <img width> attribute), without the inline size left from dragging, so later resizes —
	 * ours or Obsidian's own corner — are never blocked.
	 */
	async commitWidth(img: HTMLImageElement, width: number | null): Promise<void> {
		const before = img.getAttribute("width");
		const show = (w: string | null) => {
			if (w === null) img.removeAttribute("width");
			else img.setAttribute("width", w);
			img.removeAttribute("height");
			img.classList.remove("nis-dragging-img");
			img.setCssStyles({ width: "" });
			this.plugin.overlay.moved();
		};
		show(width === null ? null : String(width));
		// not written: don't pretend it was
		if (!(await this.updateImage(img, (m) => ({ ...m, width, height: null })))) show(before);
	}

	async editSize(img: HTMLImageElement): Promise<void> {
		const r = img.getBoundingClientRect();
		const natural = { w: img.naturalWidth || Math.round(r.width) || 1, h: img.naturalHeight || Math.round(r.height) || 1 };
		const answer = await askSize(this.app, { natural, current: { w: r.width, h: r.height }, line: this.maxWidthFor(img) });
		if (answer) await this.commitWidth(img, answer.width);
	}

	/** Ask for a size and write it to a held link. */
	async sizeLink(ref: LinkRef, info: SizeInfo): Promise<void> {
		try {
			const answer = await askSize(this.app, info);
			if (answer && !(await ref.write((m) => ({ ...m, width: answer.width, height: null })))) new Notice(t("notFound"));
		} finally {
			ref.release();
		}
	}

	// ── looking at pictures ────────────────────────────────────────────

	/**
	 * Every picture of a note, in order, from its links. (The page itself only holds those near the
	 * visible part of the note.)
	 */
	picturesOf(view: MarkdownView): Array<ViewerPicture & { from: number }> {
		const path = view.file?.path ?? "";
		const out: Array<ViewerPicture & { from: number }> = [];
		for (const link of findImageLinks(view.getViewData())) {
			if (link.shown === false || !isPicture(this.plugin, link, path)) continue;
			let src = isRemote(link.target) ? downloadUrl(link.target) : link.target;
			if (!/^[a-z][a-z0-9+.-]+:/i.test(src)) {
				const file = vaultFileOf(this.plugin, link, path);
				if (!file) continue;
				src = this.app.vault.getResourcePath(file);
			}
			out.push({ src, caption: captionIn(link), from: link.from });
		}
		return out;
	}

	async openLightbox(img: HTMLImageElement): Promise<void> {
		const { resolver, overlay, lightbox, decorator } = this.plugin;
		const own = { src: img.currentSrc || img.src, caption: decorator.captionOf(img) };
		const view = img.closest(".markdown-embed") ? null : resolver.findView(img);
		const link = view ? await resolver.read(img) : null;
		const pictures = view && link ? this.picturesOf(view) : [];
		const index = pictures.findIndex((p) => p.from === link?.from);
		overlay.hide();
		// what the page shows is certain; the note's other pictures come from their links
		if (index < 0) lightbox.open(img.ownerDocument, [own], 0);
		else {
			pictures[index] = { ...pictures[index], src: own.src };
			lightbox.open(img.ownerDocument, pictures, index);
		}
	}

	async openOriginal(img: HTMLImageElement): Promise<void> {
		const { resolver } = this.plugin;
		const target = img.closest(".internal-embed")?.getAttribute("src") ?? (await resolver.read(img))?.target ?? "";
		if (/^https?:/i.test(target)) {
			window.open(target);
			return;
		}
		let path = target;
		try {
			path = decodeURIComponent(target);
		} catch {
			/* keep */
		}
		if (path) await this.app.workspace.openLinkText(path, resolver.sourcePathOf(img), "tab");
	}

	/**
	 * Copy the picture to the clipboard as PNG. A displayed online picture cannot be read back (the
	 * browser forbids reading pixels from another site), so online pictures are downloaded first.
	 */
	async copyImage(img: HTMLImageElement): Promise<void> {
		const doc = img.ownerDocument;
		const src = img.currentSrc || img.getAttribute("src") || "";
		try {
			if (isRemote(src)) await copyPicture(doc, await decodePicture(doc, await download(downloadUrl(src))));
			else {
				const canvas = drawToCanvas(doc, img, img.naturalWidth || img.width, img.naturalHeight || img.height);
				await copyCanvas(canvas).finally(() => release(canvas));
			}
			new Notice(t("copied"));
		} catch (err) {
			console.error("Image Studio: copy failed", err);
			new Notice(t("copyFailed"));
		}
	}

	async copyDebugInfo(img: HTMLImageElement): Promise<void> {
		const { resolver, manifest } = this.plugin;
		const link = await resolver.read(img).catch(() => null);
		await this.copyText(img.ownerDocument, describeImage(img, link, manifest.version, resolver.findView(img)?.getMode() ?? "?"), t("debugCopied"));
	}

	// ── editing the picture ────────────────────────────────────────────

	/**
	 * Edit the picture itself (crop, rotate, annotate). The result is saved as a NEW image — uploaded
	 * through PicGo for online images, or written beside the original for vault images — and the link is
	 * pointed at it, keeping alignment, caption and width. The original is left untouched.
	 */
	async editImage(img: HTMLImageElement): Promise<void> {
		const ref = await this.hold(img);
		if (ref) await this.editLink(ref, img, img.ownerDocument);
	}

	/** Format, quality and size limit for saving an edited picture (from the settings and its file type). */
	private exportOptions(target: string, mime: string): ExportOptions {
		const s = this.plugin.settings;
		return {
			...outputFormat(target, s.outputFormat, mime),
			quality: Math.min(100, Math.max(10, s.outputQuality)) / 100,
			maxEdge: parseInt(s.maxEdge, 10) || 0,
		};
	}

	/** Open the image editor for a held link, which is let go of when the editor closes. */
	async editLink(ref: LinkRef, img: HTMLImageElement | null, doc: Document): Promise<void> {
		const { plugin } = this;
		const { link } = ref;
		const loading = new Notice(t("loadingImage"), 0);
		let picture: LoadedPicture;
		try {
			picture = await loadPicture(plugin, link, ref.notePath, img, doc);
		} catch (err) {
			ref.release();
			console.error("Image Studio: could not load", link.target, err);
			new Notice(err instanceof RequestError ? `${t("loadFailed")} (${err.message})` : t("loadFailed"));
			return;
		} finally {
			loading.hide();
		}
		new ImageEditorModal(this.app, {
			picture,
			output: this.exportOptions(link.target, picture.mime),
			prefs: plugin.settings.editorPrefs,
			onPrefs: (prefs) => {
				plugin.settings.editorPrefs = prefs;
				void plugin.saveData(plugin.settings);
			},
			save: this.saver(ref, doc),
			onClosed: () => ref.release(),
		}).open();
	}

	/** How an edited picture is saved and its link pointed at it. */
	private saver(ref: LinkRef, doc: Document): SaveHandler {
		const { plugin } = this;
		const { link } = ref;
		// an upload that has succeeded is not repeated when only the rest is tried again
		let uploaded: { image: EditedImage; url: string } | null = null;
		const relink = async (target: string, signal: AbortSignal) => {
			if (signal.aborted) return; // the user closed the editor: leave the note alone
			if (await ref.write((m) => m, target)) new Notice(t("edited"));
			// the picture is safe, but its link was deleted or changed meanwhile: don't lose the address
			else await this.copyText(doc, target, t("savedNotLinked"));
		};
		const inVault: SaveHandler = async (image, status, signal) => {
			status(t("saving"));
			await relink(await saveAsAttachment(plugin, link, image, editedName(link.target, image.ext), ref.notePath), signal);
		};
		if (!isRemote(link.target)) {
			return async (image, status, signal) => {
				status(t("saving"));
				await relink(await saveBeside(plugin, link, image, editedName(link.target, image.ext), ref.notePath), signal);
			};
		}
		return async (image, status, signal) => {
			const instead = { label: t("saveInVault"), save: inVault };
			if (!Platform.isDesktopApp) throw new SaveProblem(t("desktopOnly"), instead);
			status(t("uploading"));
			try {
				if (uploaded?.image !== image) uploaded = { image, url: await uploadWithPicGo(plugin, image, editedName(link.target, image.ext)) };
			} catch (err) {
				throw new SaveProblem(err instanceof Error ? err.message : String(err), instead);
			}
			await relink(uploaded.url, signal);
		};
	}
}
