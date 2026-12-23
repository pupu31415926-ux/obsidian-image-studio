import { type Extension, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { MarkdownView, Notice, setIcon } from "obsidian";
import { isRemote } from "./edit-image";
import { t, tf } from "./i18n";
import { githubPictureUrl } from "./link-check";
import type ImageStudioPlugin from "./main";
import { cmOf } from "./source";

/** A notice in an editor: after the link that ends at `pos`. */
interface Spot {
	pos: number;
	src: string;
}

const setSpots = StateEffect.define<Spot[]>();

/** An online picture that was asked for and could not be loaded. */
export function hasFailed(img: HTMLImageElement): boolean {
	return img.complete && img.naturalWidth === 0 && isRemote(img.getAttribute("src") ?? "");
}

/**
 * Is this picture part of the text CodeMirror manages (rather than inside a closed widget such as a
 * table or callout)? CodeMirror reads whatever is added next to it back into the note as text, so
 * nothing may be inserted there from outside.
 */
function inEditorText(img: HTMLImageElement): boolean {
	const content = img.closest(".cm-content");
	if (!content) return false;
	for (let el = img.parentElement; el && el !== content; el = el.parentElement) {
		if (el.getAttribute("contenteditable") === "false") return false;
	}
	return true;
}

/**
 * In-note notice for an online picture that failed to load: what went wrong, the address, and
 * buttons to retry, copy the address, open it in the browser — or fix a GitHub page link.
 *
 * In rendered content the notice is placed after the picture. In a Live Preview editor it is a
 * CodeMirror decoration, which is never part of the note's text.
 */
export class BrokenImages {
	/** Register with the plugin's `registerEditorExtension`. */
	readonly extension: Extension;
	private field: StateField<DecorationSet>;

	constructor(private plugin: ImageStudioPlugin) {
		const notices = (spots: Spot[]) =>
			Decoration.set(
				spots.map((s) => Decoration.widget({ widget: new NoticeWidget(s.src, this), side: -1 }).range(s.pos)),
				true,
			);
		this.field = StateField.define<DecorationSet>({
			create: () => Decoration.none,
			update: (value, tr) => {
				let next = value.map(tr.changes);
				for (const e of tr.effects) if (e.is(setSpots)) next = notices(e.value);
				return next;
			},
			provide: (f) => EditorView.decorations.from(f),
		});
		this.extension = this.field;
	}

	private boxes = new WeakMap<HTMLImageElement, HTMLElement>();

	/** The notice placed after this picture in rendered content, if there is one. */
	boxOf(img: HTMLImageElement): HTMLElement | null {
		const box = this.boxes.get(img);
		return box?.isConnected ? box : null;
	}

	/** Show the notice for a failed picture. */
	mark(img: HTMLImageElement): void {
		if (!this.plugin.settings.showBroken || inEditorText(img)) return; // editors: see syncEditors
		const src = img.getAttribute("src") ?? "";
		if (!isRemote(src) || this.boxOf(img)) return;
		img.classList.add("nis-broken-img");
		const box = this.build(img.ownerDocument, src, () => img);
		this.boxes.set(img, box);
		img.after(box);
	}

	unmark(img: HTMLImageElement): void {
		img.classList.remove("nis-broken-img");
		this.boxOf(img)?.remove();
	}

	/** Bring the notices in every Live Preview editor in line with the pictures that failed there. */
	syncEditors(): void {
		for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const cm = leaf.view instanceof MarkdownView && leaf.view.getMode() === "source" ? cmOf(leaf.view) : null;
			const shown = cm?.state.field(this.field, false);
			if (!cm || !shown) continue;
			const spots = new Map<number, string>();
			const imgs = Array.from(cm.contentDOM.querySelectorAll("img")).filter((i) => inEditorText(i));
			for (const img of this.plugin.settings.showBroken ? imgs : []) {
				const link = hasFailed(img) ? this.plugin.resolver.linkInEditor(img) : null;
				if (link) spots.set(link.to, img.getAttribute("src") ?? "");
				img.classList.toggle("nis-broken-img", !!link);
			}
			const before = new Map<number, string>();
			const { from: top, to: bottom } = cm.viewport;
			for (const it = shown.iter(); it.value; it.next()) {
				const { src } = (it.value.spec as { widget: NoticeWidget }).widget;
				before.set(it.from, src);
				// pictures scrolled out of view are not in the document: keep their notices
				if (this.plugin.settings.showBroken && (it.from < top || it.from > bottom)) spots.set(it.from, src);
			}
			if (before.size === spots.size && Array.from(spots).every(([pos, src]) => before.get(pos) === src)) continue;
			cm.dispatch({ effects: setSpots.of(Array.from(spots, ([pos, src]) => ({ pos, src }))) });
		}
	}

	/** The failed picture nearest to its notice in an editor. */
	pictureOf(cm: EditorView, box: HTMLElement, src: string): HTMLImageElement | null {
		const pos = cm.posAtDOM(box);
		let best: HTMLImageElement | null = null;
		let bestD = Infinity;
		cm.contentDOM.querySelectorAll<HTMLImageElement>("img.nis-broken-img").forEach((img) => {
			if (img.getAttribute("src") !== src) return;
			const d = Math.abs((this.plugin.resolver.linkInEditor(img)?.to ?? Infinity) - pos);
			if (!best || d < bestD) {
				best = img;
				bestD = d;
			}
		});
		return best;
	}

	build(doc: Document, src: string, picture: (box: HTMLElement) => HTMLImageElement | null): HTMLElement {
		const box = doc.createElement("span");
		box.className = "nis-broken-box nis-ui";
		box.setAttribute("contenteditable", "false");
		const head = box.createSpan({ cls: "nis-broken-head" });
		setIcon(head.createSpan({ cls: "nis-broken-icon" }), "image-off");
		const raw = githubPictureUrl(src);
		head.createSpan({ cls: "nis-broken-title", text: raw ? t("reasonBlob") : t("brokenTitle") });
		box.createSpan({ cls: "nis-broken-url", text: src, attr: { title: src } });
		const actions = box.createSpan({ cls: "nis-broken-actions" });
		const button = (label: string, fn: () => void, cta = false) => {
			const b = actions.createEl("button", { text: label, cls: cta ? "mod-cta" : "" });
			// keep the click away from the editor (it would move the cursor into the link)
			b.addEventListener("mousedown", (e) => {
				e.preventDefault();
				e.stopPropagation();
			});
			b.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				fn();
			});
		};
		const withPicture = (fn: (img: HTMLImageElement) => void) => () => {
			const img = picture(box);
			if (img) fn(img);
			else new Notice(t("notFound"));
		};
		if (raw) button(t("fixRaw"), withPicture((img) => void this.fix(img, raw)), true);
		button(t("retry"), withPicture((img) => this.retry(img)));
		button(t("copyUrl"), () => {
			void navigator.clipboard.writeText(src).then(() => new Notice(t("urlCopied")));
		});
		button(t("openInBrowser"), () => window.open(src));
		return box;
	}

	private retry(img: HTMLImageElement): void {
		const src = img.getAttribute("src");
		this.unmark(img);
		// setting the attribute again starts a new request
		if (src) img.setAttribute("src", src);
	}

	private async fix(img: HTMLImageElement, url: string): Promise<void> {
		const done = await this.plugin.resolver.update(img, (m) => m, url);
		if (done == null) new Notice(t("notFound"));
		else new Notice(tf("fixedN", { n: 1 }));
	}

	/** Remove every notice (plugin unload, or the setting was turned off). Editors drop theirs by themselves. */
	stripAll(doc: Document): void {
		doc.querySelectorAll(".nis-broken-box").forEach((b) => {
			if (!b.classList.contains("nis-broken-widget")) b.remove();
		});
		doc.querySelectorAll(".nis-broken-img").forEach((i) => i.classList.remove("nis-broken-img"));
	}
}

class NoticeWidget extends WidgetType {
	constructor(
		readonly src: string,
		private owner: BrokenImages,
	) {
		super();
	}

	eq(other: NoticeWidget): boolean {
		return other.src === this.src;
	}

	toDOM(cm: EditorView): HTMLElement {
		const box = this.owner.build(cm.dom.ownerDocument, this.src, (el) => this.owner.pictureOf(cm, el, this.src));
		box.classList.add("nis-broken-widget");
		return box;
	}

	ignoreEvent(): boolean {
		return true;
	}
}
