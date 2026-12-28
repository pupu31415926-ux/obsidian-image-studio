import { FileSystemAdapter, normalizePath } from "obsidian";
import type { EditedImage } from "./edit-image";
import { t, tf } from "./i18n";
import type ImageStudioPlugin from "./main";
import { request } from "./request";

/** Uploading may take a while: PicGo answers when the image host has the file. */
const UPLOAD_TIMEOUT = 120_000;
/** Files left behind by a crash are removed at the next start when they are older than this. */
const LEFTOVER_AGE = 60 * 60_000;

/** The upload address for what was typed in the settings: `127.0.0.1:36677` is enough. */
export function uploadEndpoint(server: string): string {
	const s = server.trim();
	try {
		const url = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
		if (url.pathname === "/") url.pathname = "/upload";
		return url.href;
	} catch {
		return s;
	}
}

/**
 * The address of the uploaded picture in the server's answer: PicGo sends `{ success, result: [url] }`,
 * PicList also `fullResult: [{ imgUrl }]`. Returns an error message when there is none.
 */
export function readAnswer(status: number, body: unknown): { url: string } | { error: string } {
	const b = (body && typeof body === "object" ? body : {}) as { success?: unknown; result?: unknown; fullResult?: unknown; message?: unknown; msg?: unknown };
	const first = (list: unknown): string => {
		const v: unknown = Array.isArray(list) ? list[0] : list;
		if (typeof v === "string") return v.trim();
		const o = (v ?? {}) as Record<string, unknown>;
		return [o.imgUrl, o.url].find((x): x is string => typeof x === "string") ?? "";
	};
	const url = [first(b.result), first(b.fullResult)].find((u) => /^https?:\/\/\S/i.test(u));
	if (status < 400 && b.success !== false && url) return { url };
	const said = [b.message, b.msg, first(b.result)].find((m): m is string => typeof m === "string" && !!m.trim());
	return { error: said ?? `HTTP ${status}` };
}

const folderOf = (plugin: ImageStudioPlugin): string =>
	normalizePath(`${plugin.manifest.dir ?? `${plugin.app.vault.configDir}/plugins/${plugin.manifest.id}`}/upload-tmp`);

/**
 * Upload through the PicGo / PicList server running on this computer, so the user's own image-host
 * settings are used and no credentials are stored in Obsidian. Returns the new image URL.
 *
 * Never tried twice by itself: a request without an answer may have arrived all the same.
 */
export async function uploadWithPicGo(plugin: ImageStudioPlugin, image: EditedImage, fileName: string): Promise<string> {
	const adapter = plugin.app.vault.adapter;
	if (!(adapter instanceof FileSystemAdapter)) throw new Error(t("desktopOnly"));
	const dir = folderOf(plugin);
	if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
	const file = normalizePath(`${dir}/${fileName}`);
	await adapter.writeBinary(file, image.data);
	try {
		const res = await request(
			{
				url: uploadEndpoint(plugin.settings.picgoServer),
				method: "POST",
				contentType: "application/json",
				body: JSON.stringify({ list: [adapter.getFullPath(file)] }),
			},
			{ timeout: UPLOAD_TIMEOUT },
		).catch((err: { kind?: string; message: string }) => {
			throw new Error(err.kind === "timeout" ? tf("uploadFailed", err.message) : t("picgoUnreachable"));
		});
		let body: unknown = null;
		try {
			body = res.json;
		} catch {
			/* not JSON */
		}
		const answer = readAnswer(res.status, body);
		if ("error" in answer) throw new Error(tf("uploadFailed", answer.error));
		return answer.url;
	} finally {
		await adapter.remove(file).catch(() => {
			/* already gone */
		});
	}
}

/** Remove temporary files that an upload could not clean up (Obsidian was closed or crashed meanwhile). */
export async function removeLeftovers(plugin: ImageStudioPlugin): Promise<void> {
	const { adapter } = plugin.app.vault;
	const dir = folderOf(plugin);
	try {
		if (!(await adapter.exists(dir))) return;
		for (const file of (await adapter.list(dir)).files) {
			const stat = await adapter.stat(file);
			if (stat && Date.now() - stat.mtime > LEFTOVER_AGE) await adapter.remove(file);
		}
	} catch (err) {
		console.warn("Image Studio: could not tidy up", dir, err);
	}
}
