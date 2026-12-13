import { FileSystemAdapter, TFile, normalizePath, requestUrl } from "obsidian";
/** An edited picture, encoded and ready to be saved. */
export interface EditedImage {
	data: ArrayBuffer;
	mime: string;
	ext: string;
}
import { t, tf } from "./i18n";
import type { ImageLink } from "./links";
import type ImageStudioPlugin from "./main";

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
 * BMP…) becomes PNG. Otherwise the chosen format.
 */
export function outputFormat(target: string, setting: OutputFormatSetting = "keep"): { mime: string; ext: string } {
	if (setting === "png") return { mime: "image/png", ext: "png" };
	if (setting === "jpeg") return { mime: "image/jpeg", ext: "jpg" };
	if (setting === "webp") return { mime: "image/webp", ext: "webp" };
	const ext = (/\.([a-z0-9]+)$/i.exec(target.trim().replace(/[?#].*$/, "").replace(/>$/, ""))?.[1] ?? "").toLowerCase();
	if (ext === "jpg" || ext === "jpeg" || ext === "jfif") return { mime: "image/jpeg", ext: "jpg" };
	if (ext === "webp") return { mime: "image/webp", ext: "webp" };
	return { mime: "image/png", ext: "png" };
}

/** `photo.png` → `photo-edit-k3x9z.png` (an earlier `-edit-…` suffix is replaced, not stacked). */
export function editedName(target: string, ext: string): string {
	const base = baseName(target).replace(/-edit-[a-z0-9]{4,6}$/i, "");
	return `${base}-edit-${Date.now().toString(36).slice(-5)}.${ext}`;
}

/** Decode image bytes (any format the browser knows) into a full-size canvas. */
export async function decodePicture(doc: Document, data: ArrayBuffer): Promise<HTMLCanvasElement> {
	const url = URL.createObjectURL(new Blob([data]));
	try {
		const el = doc.createElement("img");
		el.src = url;
		await el.decode();
		return drawToCanvas(doc, el, el.naturalWidth, el.naturalHeight);
	} finally {
		window.setTimeout(() => URL.revokeObjectURL(url), 0);
	}
}

function drawToCanvas(doc: Document, src: CanvasImageSource, w: number, h: number): HTMLCanvasElement {
	const canvas = doc.createElement("canvas");
	canvas.width = Math.max(1, w);
	canvas.height = Math.max(1, h);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is not available");
	ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
	return canvas;
}

/** Download an online image (Obsidian's requestUrl is not limited by CORS, unlike reading an <img>). */
export async function fetchPicture(doc: Document, url: string): Promise<HTMLCanvasElement> {
	const res = await requestUrl({ url: downloadUrl(url) });
	return decodePicture(doc, res.arrayBuffer);
}

/** The vault file an image link points to, or null. */
export function vaultFileOf(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string): TFile | null {
	let linkpath = link.kind === "wiki" ? link.linkpath.split("#")[0] : link.url.replace(/^<|>$/g, "");
	try {
		linkpath = decodeURIComponent(linkpath);
	} catch {
		/* keep */
	}
	return plugin.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
}

/**
 * Load the picture of a link into a canvas at full size: online images are downloaded, vault images
 * read from the file (or taken from the displayed <img> when there is one).
 */
export async function loadPicture(
	plugin: ImageStudioPlugin,
	link: ImageLink,
	sourcePath: string,
	img: HTMLImageElement | null,
	doc: Document,
): Promise<HTMLCanvasElement> {
	if (isRemote(link.target)) return fetchPicture(doc, link.target);
	if (img && img.isConnected) {
		if (!img.complete || !img.naturalWidth) await img.decode();
		if (img.naturalWidth) return drawToCanvas(doc, img, img.naturalWidth, img.naturalHeight);
	}
	const file = vaultFileOf(plugin, link, sourcePath);
	if (!file) throw new Error(t("notFound"));
	return decodePicture(doc, await plugin.app.vault.readBinary(file));
}

/** A canvas as PNG (for the clipboard, which only takes PNG). */
export function canvasToPng(canvas: HTMLCanvasElement): Promise<Blob> {
	return new Promise<Blob>((resolve, reject) =>
		canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Export failed"))), "image/png"),
	);
}

/** Copy a canvas to the clipboard as a PNG image. */
export async function copyCanvas(canvas: HTMLCanvasElement): Promise<void> {
	const blob = await canvasToPng(canvas);
	await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}

export interface ExportOptions {
	mime: string;
	ext: string;
	/** 0–1, for JPEG and WebP */
	quality: number;
	/** longest side in pixels; 0 = keep the size */
	maxEdge: number;
}

/** Shrink so that the longest side is at most `maxEdge` (halving first, for a sharp result). */
export function limitSize(canvas: HTMLCanvasElement, maxEdge: number): HTMLCanvasElement {
	const long = Math.max(canvas.width, canvas.height);
	if (!maxEdge || long <= maxEdge) return canvas;
	const doc = canvas.ownerDocument;
	const k = maxEdge / long;
	const tw = Math.max(1, Math.round(canvas.width * k));
	const th = Math.max(1, Math.round(canvas.height * k));
	let cur = canvas;
	while (cur.width / 2 >= tw && cur.height / 2 >= th) {
		const half = doc.createElement("canvas");
		half.width = Math.round(cur.width / 2);
		half.height = Math.round(cur.height / 2);
		const hctx = half.getContext("2d")!;
		hctx.imageSmoothingQuality = "high";
		hctx.drawImage(cur, 0, 0, half.width, half.height);
		cur = half;
	}
	const out = doc.createElement("canvas");
	out.width = tw;
	out.height = th;
	const ctx = out.getContext("2d")!;
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(cur, 0, 0, tw, th);
	return out;
}

/** Encode the edited picture with the chosen format, quality and size limit. */
export async function encodePicture(canvas: HTMLCanvasElement, opts: ExportOptions): Promise<EditedImage> {
	let out = limitSize(canvas, opts.maxEdge);
	if (opts.mime === "image/jpeg") {
		// JPEG has no transparency: put transparent parts on white instead of black
		const flat = out.ownerDocument.createElement("canvas");
		flat.width = out.width;
		flat.height = out.height;
		const ctx = flat.getContext("2d")!;
		ctx.fillStyle = "#fff";
		ctx.fillRect(0, 0, flat.width, flat.height);
		ctx.drawImage(out, 0, 0);
		out = flat;
	}
	const blob = await new Promise<Blob>((resolve, reject) =>
		out.toBlob((b) => (b ? resolve(b) : reject(new Error("Export failed"))), opts.mime, opts.quality),
	);
	// a browser without an encoder for the format falls back to PNG
	const mime = blob.type || opts.mime;
	const ext = mime === opts.mime ? opts.ext : mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : "png";
	return { data: await blob.arrayBuffer(), mime, ext };
}

interface PicGoResponse {
	success?: boolean;
	result?: unknown;
	message?: string;
	msg?: string;
}

/**
 * Upload through the PicGo / PicList server running on this computer, so the user's own image-host
 * settings are used and no credentials are stored in Obsidian. Returns the new image URL.
 */
export async function uploadWithPicGo(plugin: ImageStudioPlugin, image: EditedImage, fileName: string): Promise<string> {
	const adapter = plugin.app.vault.adapter;
	if (!(adapter instanceof FileSystemAdapter)) throw new Error(t("desktopOnly"));
	const pluginDir = plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`;
	const dir = normalizePath(`${pluginDir}/upload-tmp`);
	if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
	const rel = normalizePath(`${dir}/${fileName}`);
	await adapter.writeBinary(rel, image.data);
	try {
		let res;
		try {
			res = await requestUrl({
				url: plugin.settings.picgoServer,
				method: "POST",
				contentType: "application/json",
				body: JSON.stringify({ list: [adapter.getFullPath(rel)] }),
				throw: false,
			});
		} catch {
			throw new Error(t("picgoUnreachable"));
		}
		let body: PicGoResponse | null = null;
		try {
			body = res.json as PicGoResponse;
		} catch {
			/* not JSON */
		}
		const url = Array.isArray(body?.result) ? (body.result[0] as unknown) : undefined;
		if (res.status >= 400 || !body?.success || typeof url !== "string" || !url) {
			throw new Error(tf("uploadFailed", body?.message || body?.msg || `HTTP ${res.status}`));
		}
		return url;
	} finally {
		try {
			await adapter.remove(rel);
		} catch {
			/* already gone */
		}
	}
}

/** The written path / URL of a link (without <…>), and the same with its file name replaced. */
export function retargetText(link: ImageLink, newName: string): string {
	const written = link.kind === "wiki" ? link.linkpath.split("#")[0] : link.url.replace(/^<|>$/g, "");
	const slash = written.lastIndexOf("/");
	const prefix = written.slice(0, slash + 1);
	const encoded = link.kind === "md" && !link.url.startsWith("<") && /%[0-9a-f]{2}/i.test(written);
	return prefix + (encoded ? encodeURI(newName) : newName);
}
