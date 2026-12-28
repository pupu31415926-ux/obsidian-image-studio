import { EditorView } from "@codemirror/view";
import { App, type Editor, type MarkdownFileInfo, MarkdownView, TFile } from "obsidian";
import { type Anchor, type ImageLink, type Meta, anchorOf, findAnchor, findImageLinks, planEdit } from "./links";

/** The CodeMirror editor behind a note's editor (Obsidian exposes it, undocumented, as `editor.cm`). */
export function cmOf(view: MarkdownFileInfo): EditorView | null {
	return (view.editor as unknown as { cm?: EditorView } | undefined)?.cm ?? null;
}

/** A tab that shows this note in an editor, if any. */
export function editorOf(app: App, path: string): MarkdownView | null {
	for (const leaf of app.workspace.getLeavesOfType("markdown")) {
		const { view } = leaf;
		if (view instanceof MarkdownView && view.file?.path === path && view.getMode() === "source") return view;
	}
	return null;
}

/** Every link that is being held. */
const held = new Set<LinkRef>();

/** Register with the plugin's `registerEditorExtension`: keeps `LinkRef`s in place while people type. */
export const followLinks = EditorView.updateListener.of((u) => {
	if (u.docChanged) for (const ref of held) ref.edited(u.view, (pos) => u.changes.mapPos(pos, 1));
});

/** A note was renamed or moved: links held in it are found at its new place. */
export function followRename(from: string, to: string): void {
	for (const ref of held) ref.renamed(from, to);
}

/**
 * One image link of a note, held while something is done with it that takes time (a dialog, an
 * upload, the image editor). The note may be edited, moved to another tab or synced meanwhile.
 *
 * Writing goes through the open editor where there is one, so it can be undone, and through the
 * vault otherwise.
 */
export class LinkRef {
	private anchor: Anchor;
	private cm: EditorView | null = null;
	private position: number | null = null;

	constructor(
		private app: App,
		private path: string,
		text: string,
		link: ImageLink,
		/** Where the link was found: a tab, or an editor somewhere else, such as on a canvas. */
		private home: MarkdownFileInfo | null = null,
	) {
		this.anchor = anchorOf(text, link);
		this.follow(home && cmOf(home), link.from);
		held.add(this);
	}

	/** The note the link is in. */
	get notePath(): string {
		return this.path;
	}

	/** The link as it was when last seen. */
	get link(): ImageLink {
		return this.anchor.link;
	}

	private follow(cm: EditorView | null, position: number): void {
		this.cm = cm;
		this.position = cm ? position : null;
	}

	renamed(from: string, to: string): void {
		if (this.path === from) this.path = to;
	}

	edited(cm: EditorView, map: (pos: number) => number): void {
		if (cm === this.cm && this.position !== null) this.position = map(this.position);
	}

	/** Stop following the link. */
	release(): void {
		held.delete(this);
		this.follow(null, 0);
		this.home = null;
	}

	/** An open editor to write to: the one the link was found in while it still shows the note, or any other. */
	private openEditor(): { info: MarkdownFileInfo; editor: Editor } | null {
		const { home } = this;
		const stillThere = home?.file?.path === this.path && cmOf(home)?.dom.isConnected && (!(home instanceof MarkdownView) || home.getMode() === "source");
		const info = stillThere ? home : editorOf(this.app, this.path);
		return info?.editor ? { info, editor: info.editor } : null;
	}

	/** The link in this text, with the edit to make there, or null when it is not certain which one it is. */
	private plan(text: string, change: (meta: Meta, link: ImageLink) => Meta, newTarget?: string, cm: EditorView | null = null) {
		const links = findImageLinks(text);
		const link = findAnchor(text, this.anchor, cm && cm === this.cm ? this.position : null, links);
		return link ? planEdit(text, link, change({ align: link.align, caption: link.caption, width: link.width, height: link.height }, link), newTarget) : null;
	}

	/**
	 * Change the link. What was changed in it meanwhile (say, its caption while the picture was being
	 * edited) is kept. Returns false when the link is gone or can't be told apart.
	 */
	async write(change: (meta: Meta, link: ImageLink) => Meta, newTarget?: string): Promise<boolean> {
		const open = this.openEditor();
		if (open) {
			const { info, editor } = open;
			const cm = cmOf(info);
			const text = editor.getValue();
			const edit = this.plan(text, change, newTarget, cm);
			if (!edit) return false;
			if (edit.insert !== text.slice(edit.from, edit.to)) {
				editor.replaceRange(edit.insert, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to));
				// another tab may show this note in Reading view: don't let it wait for the next autosave
				if (info instanceof MarkdownView) void info.save();
			}
			this.seen(editor.getValue(), edit.from);
			if (cm && this.cm) this.follow(cm, edit.from);
			return true;
		}
		const file = this.app.vault.getAbstractFileByPath(this.path);
		// (a canvas also holds links, but not as plain text)
		if (!(file instanceof TFile) || file.extension !== "md") return false;
		let done = false;
		const after = await this.app.vault.process(file, (data) => {
			const edit = this.plan(data, change, newTarget);
			if (!edit) return data;
			done = true;
			this.lastFrom = edit.from;
			return data.slice(0, edit.from) + edit.insert + data.slice(edit.to);
		});
		if (done) this.seen(after, this.lastFrom);
		return done;
	}
	private lastFrom = 0;

	private seen(text: string, from: number): void {
		const links = findImageLinks(text);
		const link = links.find((l) => l.from === from);
		if (link) this.anchor = anchorOf(text, link, links);
	}
}
