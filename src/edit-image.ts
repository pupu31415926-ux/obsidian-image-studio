import { FileSystemAdapter, normalizePath, requestUrl } from "obsidian";
import type { EditedImage } from "./editor";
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

/** Keep JPEG and WebP; everything else (PNG, GIF, SVG, BMP…) is saved as PNG. */
export function outputFormat(target: string): { mime: string; ext: string } {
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

/** Load the picture into a canvas at full size. Online images are downloaded (Obsidian's requestUrl has no CORS limits). */
export async function loadPicture(img: HTMLImageElement, target: string): Promise<HTMLCanvasElement> {
	const doc = img.ownerDocument;
	let src: CanvasImageSource;
	let w: number;
	let h: number;
	if (isRemote(target)) {
		const res = await requestUrl({ url: downloadUrl(target) });
		const blob = new Blob([res.arrayBuffer]);
		const url = URL.createObjectURL(blob);
		try {
			const el = doc.createElement("img");
			el.src = url;
			await el.decode();
			src = el;
			w = el.naturalWidth;
			h = el.naturalHeight;
		} finally {
			window.setTimeout(() => URL.revokeObjectURL(url), 0);
		}
	} else {
		if (!img.complete || !img.naturalWidth) await img.decode();
		src = img;
		w = img.naturalWidth;
		h = img.naturalHeight;
	}
	const canvas = doc.createElement("canvas");
	canvas.width = Math.max(1, w);
	canvas.height = Math.max(1, h);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D is not available");
	ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
	return canvas;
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
