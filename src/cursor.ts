import { type Editor, type MarkdownFileInfo, MarkdownView, Notice } from "obsidian";
import { downloadUrl, isPicture, isRemote, vaultFileOf } from "./edit-image";
import { type Key, t } from "./i18n";
import { type Align, type ImageLink, findImageLinks } from "./links";
import type ImageStudioPlugin from "./main";
import { LinkRef } from "./write";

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
	const { pictures } = plugin;
	const command = (id: string, name: Key, run: (ref: LinkRef, ctx: MarkdownView | MarkdownFileInfo) => Promise<unknown>) =>
		plugin.command({
			id,
			name,
			editorCheckCallback: (checking, editor, ctx) => {
				const path = ctx.file?.path ?? "";
				const link = linkAtCursor(plugin, editor, path);
				if (!link) return false;
				if (!checking) void run(new LinkRef(plugin.app, path, editor.getValue(), link, ctx), ctx);
				return true;
			},
		});

	command("edit-image-at-cursor", "cmdEdit", (ref) => pictures.editLink(ref, null, activeDocument));

	command("size-image-at-cursor", "cmdSize", async (ref, ctx) => {
		const { link } = ref;
		const natural = (await naturalSize(plugin, link, ref.notePath)) ?? { w: link.width ?? 400, h: Math.round((link.width ?? 400) * 0.75) };
		const w = link.width ?? natural.w;
		const h = link.height ?? Math.round((w * natural.h) / natural.w);
		await pictures.sizeLink(ref, { natural, current: { w, h }, line: lineWidthOf(ctx) });
	});

	const align = async (ref: LinkRef, to: Align) => {
		if (!(await ref.write((m) => ({ ...m, align: to })))) new Notice(t("notFound"));
		ref.release();
	};
	command("align-left-at-cursor", "cmdAlignLeft", (ref) => align(ref, "left"));
	command("align-center-at-cursor", "cmdAlignCenter", (ref) => align(ref, "center"));
	command("align-right-at-cursor", "cmdAlignRight", (ref) => align(ref, "right"));

	command("caption-image-at-cursor", "cmdCaption", (ref) => pictures.captionLink(ref));
}
