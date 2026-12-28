import { Platform, TFile } from "obsidian";
import { type Source, release } from "./canvas/paint";
import { t } from "./i18n";
import { type ImageLink, isImagePath, writtenTarget } from "./links";
import type ImageStudioPlugin from "./main";
import { download, sniffMime } from "./request";

/** An edited picture, encoded and ready to be saved. */
export interface EditedImage {
	data: ArrayBuffer;
	mime: string;
	ext: string;
}

/** An online image (as opposed to a file in the vault). */
export function isRemote(target: string): boolean {
	return /^https?:\/\//i.test(target.trim());
}

/** GitHub page links (…/blob/… or …/raw/…) → the file itself on raw.githubusercontent.com. */
export function downloadUrl(url: string): string {
	const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/([^?#]+)/i.exec(url.trim());
	return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` : url.trim();
}

/** File name without folder, query or extension, in its original case. */
export function baseName(target: string): string {
	let s = target.trim().replace(/^<|>$/g, "").replace(/[?#].*$/, "");
	try {
		s = decodeURIComponent(s);
	} catch {
		/* keep */
	}
	const last = s.split(/[\\/]/).pop() || "image";
	return last.replace(/\.[^.]+$/, "") || "image";
}

export type OutputFormatSetting = "keep" | "png" | "jpeg" | "webp";

/**
 * Format of an edited image. "keep": JPEG and WebP stay as they are, everything else (PNG, GIF, SVG,
 * BMP…) becomes PNG. Otherwise the chosen format. `mime` is what the file turned out to be; it
 * decides when the address has no image extension.
 */
export function outputFormat(target: string, setting: OutputFormatSetting = "keep", mime = ""): { mime: string; ext: string } {
	if (setting === "png") return { mime: "image/png", ext: "png" };
	if (setting === "jpeg") return { mime: "image/jpeg", ext: "jpg" };
	if (setting === "webp") return { mime: "image/webp", ext: "webp" };
	const ext = (/\.([a-z0-9]+)$/i.exec(target.trim().replace(/[?#].*$/, "").replace(/>$/, ""))?.[1] ?? "").toLowerCase();
	const known = isImagePath(target);
	if (ext === "jpg" || ext === "jpeg" || ext === "jfif" || (!known && mime === "image/jpeg")) return { mime: "image/jpeg", ext: "jpg" };
	if (ext === "webp" || (!known && mime === "image/webp")) return { mime: "image/webp", ext: "webp" };
	return { mime: "image/png", ext: "png" };
}

/**
 * `photo.png` → `photo-edit-k3x9z.png` (an earlier `-edit-…` suffix is replaced, not stacked).
 * Characters that file systems or links can't hold (an online address may contain any) become "-".
 */
export function editedName(target: string, ext: string): string {
	const base =
		baseName(target)
			.replace(/-edit-[a-z0-9]{4,6}$/i, "")
			.replace(/[\\/:*?"<>|#^[\]\p{Cc}]+/gu, "-")
			.slice(0, 80)
			.replace(/^[\s.-]+|[\s.-]+$/g, "") || "image";
	return `${base}-edit-${Date.now().toString(36).slice(-5)}.${ext}`;
}

// ── loading ────────────────────────────────────────────────────────────

/** A picture at full size (or as large as can be edited here), decoded. Hand it to `release` when done. */
export interface LoadedPicture {
	source: Source;
	/** Its file type, "" if not known. */
	mime: string;
	/** It was too large and is loaded at a smaller size. */
	reduced: boolean;
}

/**
 * The most pixels a picture may have to be edited. Browsers fail without a word beyond their limits (a
 * canvas on an iPhone holds 16.7 million pixels and just stays empty above that), so a larger picture
 * is loaded smaller, and the editor says so.
 */
const maxPixels = (): number => (Platform.isMobile ? 16_777_216 : 100_000_000);
const MAX_SIDE = 16_000;

/** By how much a picture of this size has to be scaled down to be edited (1: not at all). */
export function scaleToLimits(w: number, h: number, pixels: number, side = MAX_SIDE): number {
	return Math.min(1, side / Math.max(w, h), Math.sqrt(pixels / (w * h)));
}

/** Decode image bytes (any format the browser knows). */
export async function decodePicture(doc: Document, data: ArrayBuffer): Promise<LoadedPicture> {
	const mime = sniffMime(data);
	const win = (doc.defaultView ?? window);
	const blob = new win.Blob([data], mime ? { type: mime } : {});
	const url = win.URL.createObjectURL(blob);
	try {
		// an <img> tells the size (turned the way the camera was held) before the pixels are decoded
		const img = doc.createElement("img");
		await new Promise<void>((resolve, reject) => {
			img.onload = () => resolve();
			img.onerror = () => reject(new Error(t("reasonNotImage")));
			img.src = url;
		});
		return await decodeElement(doc, img, blob, mime);
	} finally {
		win.URL.revokeObjectURL(url);
	}
}

async function decodeElement(doc: Document, img: HTMLImageElement, blob: Blob | null, mime: string): Promise<LoadedPicture> {
	const win = (doc.defaultView ?? window);
	const [nw, nh] = [img.naturalWidth || 300, img.naturalHeight || 150];
	const k = scaleToLimits(nw, nh, maxPixels());
	const [w, h] = [Math.max(1, Math.round(nw * k)), Math.max(1, Math.round(nh * k))];
	try {
		// decoded away from the main thread, and freed at once when it is closed
		const size: ImageBitmapOptions = k < 1 ? { resizeWidth: w, resizeHeight: h, resizeQuality: "high" } : {};
		const source = await win.createImageBitmap(blob ?? img, { imageOrientation: "from-image", ...size });
		if (source.width === w && source.height === h) return { source, mime, reduced: k < 1 };
		source.close(); // (an older browser that ignores the orientation)
	} catch {
		/* SVG, for one, can't be made into a bitmap */
	}
	return { source: drawToCanvas(doc, img, w, h), mime, reduced: k < 1 };
}

export function drawToCanvas(doc: Document, src: CanvasImageSource, w: number, h: number): HTMLCanvasElement {
	const canvas = doc.createElement("canvas");
	canvas.width = Math.max(1, w);
	canvas.height = Math.max(1, h);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is not available");
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
	return canvas;
}

/** The vault file an image link points to, or null. */
export function vaultFileOf(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string): TFile | null {
	let linkpath = writtenTarget(link);
	try {
		linkpath = decodeURIComponent(linkpath);
	} catch {
		/* keep */
	}
	return plugin.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
}

/** Does this link show a picture? A link without an extension (`![[My note]]`) usually embeds a note. */
export function isPicture(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string): boolean {
	if (isImagePath(link.target) || /^[a-z][a-z0-9+.-]+:/i.test(link.target)) return true;
	const file = vaultFileOf(plugin, link, sourcePath);
	return !!file && (!file.extension || isImagePath(file.path));
}

/**
 * Load the picture of a link: online images are downloaded, vault images read from the file (or taken
 * from the displayed <img> when there is no file for the link).
 */
export async function loadPicture(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string, img: HTMLImageElement | null, doc: Document): Promise<LoadedPicture> {
	if (isRemote(link.target)) return decodePicture(doc, await download(downloadUrl(link.target)));
	const file = vaultFileOf(plugin, link, sourcePath);
	if (file) return decodePicture(doc, await plugin.app.vault.readBinary(file));
	if (!img?.isConnected) throw new Error(t("notFound"));
	if (!img.complete) await img.decode();
	return decodeElement(doc, img, null, "");
}

// ── writing ────────────────────────────────────────────────────────────

/** A canvas as PNG (for the clipboard, which only takes PNG). */
export function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
	return new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Export failed"))), "image/png"),
	);
}

/** Copy a picture that is not being edited, at full size. */
export async function copyPicture(doc: Document, picture: LoadedPicture): Promise<void> {
	const canvas = drawToCanvas(doc, picture.source, picture.source.width, picture.source.height);
	try {
		await copyCanvas(canvas);
	} finally {
		release(canvas);
		release(picture.source);
	}
}

/** Copy a canvas to the clipboard as a PNG image. */
export async function copyCanvas(canvas: HTMLCanvasElement): Promise<void> {
	const blob = await canvasToPng(canvas);
	// the window the picture is in: only the focused window may write to the clipboard
	const win = canvas.ownerDocument.defaultView ?? window;
	await win.navigator.clipboard.write([new win.ClipboardItem({ "image/png": blob })]);
}

export interface ExportOptions {
	mime: string;
	ext: string;
	/** 0–1, for JPEG and WebP */
	quality: number;
	/** longest side in pixels; 0 = keep the size */
	maxEdge: number;
}

/** Encode the finished picture with the chosen format and quality. */
export async function encodeCanvas(canvas: HTMLCanvasElement, opts: ExportOptions): Promise<EditedImage> {
	const blob = await new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Export failed"))), opts.mime, opts.quality),
	);
	// a browser without an encoder for the format falls back to PNG
	const mime = blob.type || opts.mime;
	const ext = mime === opts.mime ? opts.ext : mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
	return { data: await blob.arrayBuffer(), mime, ext };
}

/** Save an edited vault image next to the original. Returns the link target to use. */
export async function saveBeside(plugin: ImageStudioPlugin, link: ImageLink, image: EditedImage, name: string, sourcePath: string): Promise<string> {
	const original = vaultFileOf(plugin, link, sourcePath);
	if (!original) throw new Error(t("notFound"));
	const folder = original.parent && !original.parent.isRoot() ? `${original.parent.path}/` : "";
	await plugin.app.vault.createBinary(`${folder}${name}`, image.data);
	return retargetText(link, name);
}

/** Save an edited picture where attachments go. Returns the link target to use in place of an online address. */
export async function saveAsAttachment(plugin: ImageStudioPlugin, link: ImageLink, image: EditedImage, name: string, sourcePath: string): Promise<string> {
	const { app } = plugin;
	const file = await app.vault.createBinary(await app.fileManager.getAvailablePathForAttachment(name, sourcePath), image.data);
	const target = app.metadataCache.fileToLinktext(file, sourcePath);
	return link.kind === "md" ? encodeURI(target) : target;
}

/** The written path / URL of a link (without <…>), and the same with its file name replaced. */
export function retargetText(link: ImageLink, newName: string): string {
	const written = writtenTarget(link);
	const slash = written.lastIndexOf("/");
	const prefix = written.slice(0, slash + 1);
	const encoded = link.kind === "md" && !link.url.startsWith("<") && /%[0-9a-f]{2}/i.test(written);
	return prefix + (encoded ? encodeURI(newName) : newName);
}
