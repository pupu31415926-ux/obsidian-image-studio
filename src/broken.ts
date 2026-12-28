import { type Extension, StateEffect, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { MarkdownView, Notice, setIcon } from "obsidian";
import { isRemote } from "./edit-image";
import { t, tf } from "./i18n";
import { githubPictureUrl } from "./link-check";
import type ImageStudioPlugin from "./main";
import { cmOf } from "./write";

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
	/** Editors that show notices now. */
	private showing = new Set<EditorView>();
	private timers = new Map<EditorView, { win: Window; id: number }>();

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
		if (!this.plugin.settings.showBroken || this.stopped) return;
		if (inEditorText(img)) {
			const cm = EditorView.findFromDOM(img.closest<HTMLElement>(".cm-editor") ?? img);
			if (cm) this.syncSoon(cm);
			return;
		}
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
		const cm = Array.from(this.showing).find((v) => v.dom.contains(img));
		if (cm) this.syncSoon(cm);
	}

	/** The text of an editor changed: a notice may have lost its link. */
	edited(cm: EditorView): void {
		if (this.showing.has(cm)) this.syncSoon(cm);
	}

	/** Pictures came or went on a page (scrolling, the cursor entering a link…). */
	pageChanged(doc: Document): void {
		for (const cm of this.showing) {
			if (!cm.dom.isConnected) this.showing.delete(cm);
			else if (cm.dom.ownerDocument === doc) this.syncSoon(cm);
		}
	}

	/** Not at once: an editor can't be changed while it is changing. */
	private syncSoon(cm: EditorView): void {
		const win = cm.dom.ownerDocument.defaultView;
		if (!win || this.timers.has(cm)) return;
		const id = win.setTimeout(() => {
			this.timers.delete(cm);
			if (cm.dom.isConnected) this.sync(cm);
		}, 50);
		this.timers.set(cm, { win, id });
	}

	private stopped = false;
	stop(): void {
		this.stopped = true;
		this.timers.forEach(({ win, id }) => win.clearTimeout(id));
		this.timers.clear();
		this.showing.clear();
	}

	/** Bring the notices in every Live Preview editor in line with the pictures that failed there. */
	syncEditors(): void {
		for (const { view } of this.plugin.app.workspace.getLeavesOfType("markdown")) {
			const cm = view instanceof MarkdownView && view.getMode() === "source" ? cmOf(view) : null;
			if (cm) this.sync(cm);
		}
	}

	private sync(cm: EditorView): void {
		const shown = cm.state.field(this.field, false);
		if (!shown) return;
		const { showBroken } = this.plugin.settings;
		const spots = new Map<number, string>();
		for (const img of cm.contentDOM.querySelectorAll("img")) {
			if (!inEditorText(img)) continue;
			const link = showBroken && hasFailed(img) ? this.plugin.resolver.linkInEditor(img) : null;
			if (link) spots.set(link.to, img.getAttribute("src") ?? "");
			if (img.classList.contains("nis-broken-img") !== !!link) this.plugin.quietly(img.ownerDocument, () => img.classList.toggle("nis-broken-img", !!link));
		}
		const before = new Map<number, string>();
		const { from: top, to: bottom } = cm.viewport;
		for (const it = shown.iter(); it.value; it.next()) {
			const { src } = (it.value.spec as { widget: NoticeWidget }).widget;
			before.set(it.from, src);
			// pictures scrolled out of view are not in the document: keep their notices
			if (showBroken && (it.from < top || it.from > bottom)) spots.set(it.from, src);
		}
		if (spots.size) this.showing.add(cm);
		else this.showing.delete(cm);
		if (before.size === spots.size && Array.from(spots).every(([pos, src]) => before.get(pos) === src)) return;
		cm.dispatch({ effects: setSpots.of(Array.from(spots, ([pos, src]) => ({ pos, src }))) });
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
		const win = doc.defaultView ?? window;
		const withPicture = (fn: (img: HTMLImageElement) => void) => () => {
			const img = picture(box);
			if (img) fn(img);
			else new Notice(t("notFound"));
		};
		if (raw) button(t("fixRaw"), withPicture((img) => void this.fix(img, raw)), true);
		button(t("retry"), withPicture((img) => this.retry(img)));
		button(t("copyUrl"), () => {
			void win.navigator.clipboard.writeText(src).then(() => new Notice(t("urlCopied")));
		});
		button(t("openInBrowser"), () => window.open(src));
		return box;
	}

	private retry(img: HTMLImageElement): void {
		const src = img.getAttribute("src");
		this.plugin.quietly(img.ownerDocument, () => {
			this.unmark(img);
			// setting the attribute again starts a new request
			if (src) img.setAttribute("src", src);
		});
	}

	private async fix(img: HTMLImageElement, url: string): Promise<void> {
		if (await this.plugin.pictures.updateImage(img, (m) => m, url)) new Notice(tf("fixedN", { n: 1 }));
	}

	/** Remove every notice (plugin unload, or the setting was turned off). Editors drop theirs by themselves. */
	strip(doc: Document): void {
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
