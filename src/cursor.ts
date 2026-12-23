import { Editor, MarkdownFileInfo, MarkdownView, Notice, TFile } from "obsidian";
import { downloadUrl, isPicture, isRemote, vaultFileOf } from "./edit-image";
import { t, type Key } from "./i18n";
import { Align, ImageLink, Meta, findImageLinks, isMeaningfulCaption, serialize } from "./links";
import type ImageStudioPlugin from "./main";

/** The image link at (or, on a line with one image, next to) the cursor, with offsets in the note. */
export function linkAtCursor(plugin: ImageStudioPlugin, editor: Editor, sourcePath: string): ImageLink | null {
	const cursor = editor.getCursor();
	// asked for by every command each time the command palette opens: most lines have no image at all
	if (!editor.getLine(cursor.line).includes("![")) return null;
	const text = editor.getValue();
	const at = editor.posToOffset(cursor);
	const lineStart = editor.posToOffset({ line: cursor.line, ch: 0 });
	const lineEnd = lineStart + editor.getLine(cursor.line).length;
	const onLine = findImageLinks(text).filter((l) => l.from <= lineEnd && l.to >= lineStart && isPicture(plugin, l, sourcePath));
	if (!onLine.length) return null;
	const inside = onLine.find((l) => at >= l.from && at <= l.to);
	if (inside) return inside;
	// nearest one on the line
	return onLine.reduce((best, l) => {
		const d = Math.min(Math.abs(at - l.from), Math.abs(at - l.to));
		const bd = Math.min(Math.abs(at - best.from), Math.abs(at - best.to));
		return d < bd ? l : best;
	});
}

/** Where a link found earlier is now: the same link text, nearest to where it was. -1 if it is gone. */
function findAgain(text: string, link: ImageLink): number {
	let best = -1;
	for (let i = text.indexOf(link.raw); i >= 0; i = text.indexOf(link.raw, i + 1)) {
		if (best < 0 || Math.abs(i - link.from) < Math.abs(best - link.from)) best = i;
	}
	return best;
}

/**
 * Replace a link that was found earlier. The note may have changed meanwhile, so look for the same
 * link text again. Falls back to the file when the editor is gone.
 */
export async function replaceLink(plugin: ImageStudioPlugin, editor: Editor | null, file: TFile | null, link: ImageLink, next: string): Promise<void> {
	if (editor) {
		try {
			const at = findAgain(editor.getValue(), link);
			if (at >= 0) {
				editor.replaceRange(next, editor.offsetToPos(at), editor.offsetToPos(at + link.raw.length));
				return;
			}
		} catch {
			/* the editor was closed: use the file */
		}
	}
	let done = false;
	if (file) {
		await plugin.app.vault.process(file, (data) => {
			const at = findAgain(data, link);
			if (at < 0) return data;
			done = true;
			return data.slice(0, at) + next + data.slice(at + link.raw.length);
		});
	}
	if (!done) throw new Error(t("notFound"));
}

/** Full size of the picture a link shows (loaded once, without CORS limits on reading the size). */
async function naturalSize(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string): Promise<{ w: number; h: number } | null> {
	let src: string | null = null;
	if (isRemote(link.target)) src = downloadUrl(link.target);
	else {
		const file = vaultFileOf(plugin, link, sourcePath);
		if (file) src = plugin.app.vault.getResourcePath(file);
	}
	if (!src) return null;
	try {
		const img = activeDocument.createElement("img");
		img.src = src;
		await img.decode();
		return { w: img.naturalWidth, h: img.naturalHeight };
	} catch {
		return null;
	}
}

/** Width available for an image in the editor (the text column). */
function lineWidthOf(ctx: MarkdownView | MarkdownFileInfo): number {
	const view = ctx instanceof MarkdownView ? ctx : null;
	const content = view?.contentEl.querySelector<HTMLElement>(".cm-content, .markdown-preview-sizer");
	if (!content) return 700;
	const cs = getComputedStyle(content);
	return Math.floor(content.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0"));
}

/**
 * Commands that act on the image under the cursor (for hotkeys and the command palette; they also
 * work on phones, where there is no hover). They only appear when the cursor is on an image line.
 */
export function registerCursorCommands(plugin: ImageStudioPlugin): void {
	const command = (id: string, name: Key, run: (editor: Editor, ctx: MarkdownView | MarkdownFileInfo, link: ImageLink) => void | Promise<void>) =>
		plugin.addCommand({
			id,
			name: t(name),
			editorCheckCallback: (checking, editor, ctx) => {
				const link = linkAtCursor(plugin, editor, ctx.file?.path ?? "");
				if (!link) return false;
				if (!checking) void run(editor, ctx, link);
				return true;
			},
		});

	const setMeta = async (editor: Editor, ctx: MarkdownView | MarkdownFileInfo, link: ImageLink, patch: Partial<Meta>) => {
		const meta: Meta = { align: link.align, caption: link.caption, width: link.width, height: link.height, ...patch };
		await replaceLink(plugin, editor, ctx.file, link, serialize(link, meta));
	};

	command("edit-image-at-cursor", "cmdEdit", async (editor, ctx, link) => {
		const file = ctx.file;
		if (!file) return;
		await plugin.openEditor(link, file.path, null, (newTarget) => replaceLink(plugin, editor, file, link, serialize(link, link, newTarget)));
	});

	command("size-image-at-cursor", "cmdSize", async (editor, ctx, link) => {
		const file = ctx.file;
		const natural = (await naturalSize(plugin, link, file?.path ?? "")) ?? { w: link.width ?? 400, h: Math.round((link.width ?? 400) * 0.75) };
		const w = link.width ?? natural.w;
		const h = link.height ?? Math.round((w * natural.h) / natural.w);
		plugin.promptSize(natural, { w, h }, lineWidthOf(ctx), (width) => {
			void setMeta(editor, ctx, link, { width, height: null }).catch(() => new Notice(t("notFound")));
		});
	});

	const aligns: Array<[string, Key, Align]> = [
		["align-left-at-cursor", "cmdAlignLeft", "left"],
		["align-center-at-cursor", "cmdAlignCenter", "center"],
		["align-right-at-cursor", "cmdAlignRight", "right"],
	];
	for (const [id, name, align] of aligns) {
		command(id, name, (editor, ctx, link) => setMeta(editor, ctx, link, { align }));
	}

	command("caption-image-at-cursor", "cmdCaption", (editor, ctx, link) => {
		const initial = isMeaningfulCaption(link.caption, link.target) ? link.caption : "";
		plugin.promptCaption(initial, (caption) => {
			void setMeta(editor, ctx, link, { caption }).catch(() => new Notice(t("notFound")));
		});
	});
}
