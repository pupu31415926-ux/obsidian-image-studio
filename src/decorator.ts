import { type Kind, classify } from "./layout";
import { ALIGNS, type Align, type ImageLink, type Meta, isMeaningfulCaption, keyOf, parseSegments } from "./links";
import type ImageStudioPlugin from "./main";

type Look = Pick<Meta, "align" | "caption">;

/** Classes the plugin puts on a picture or its container. */
const LAYOUT_CLASSES = [
	...["img", "host", "img-host", "has-caption", "row-item", "row-flex", "row-last", "block", "clear", "row-left", "row-center", "row-right"].map((c) => `nis-${c}`),
	...ALIGNS.map((a) => `nis-align-${a}`),
];

/** Applies alignment classes and captions to rendered images, based on their source links. */
export class Decorator {
	private looks = new WeakMap<HTMLImageElement, Look>();
	private kinds = new WeakMap<HTMLImageElement, Kind>();
	private seq = new WeakMap<HTMLImageElement, number>();
	private stopped = false;
	/** One per window: a window only reports size changes to its own observers. */
	private captionSizes = new Map<Window, ResizeObserver>();

	constructor(private plugin: ImageStudioPlugin) {}

	stop(): void {
		this.stopped = true;
		this.captionSizes.forEach((o) => o.disconnect());
		this.captionSizes.clear();
	}

	forget(win: Window): void {
		this.captionSizes.get(win)?.disconnect();
		this.captionSizes.delete(win);
	}

	captionOf(img: HTMLImageElement): string {
		return this.looks.get(img)?.caption ?? "";
	}

	kindOf(img: HTMLImageElement): Kind {
		return this.kinds.get(img) ?? "block";
	}

	/** Alignment actually applied, given the image's layout kind and the default-alignment setting. */
	effectiveAlign(img: HTMLImageElement, kind: Kind = this.kindOf(img)): Align | null {
		const a = this.looks.get(img)?.align ?? null;
		if (kind === "inline") return a === "wrap-left" || a === "wrap-right" ? a : null;
		if (a) return a;
		return this.plugin.settings.defaultAlign === "center" ? "center" : null;
	}

	/** Centered blocks grow on both sides while dragging a handle. */
	resizeFactor(img: HTMLImageElement): number {
		return this.kindOf(img) === "block" && this.effectiveAlign(img) === "center" ? 2 : 1;
	}

	/** Bring a picture in line with its link. Done at once wherever the link is known without reading a file. */
	decorate(img: HTMLImageElement): void {
		if (this.stopped) return;
		const link = this.plugin.resolver.readNow(img);
		if (link !== undefined) {
			this.apply(img, link ? lookOf(link) : lookOfElement(img));
			return;
		}
		if (!this.looks.has(img)) this.apply(img, lookOfElement(img)); // until the file is read
		const n = (this.seq.get(img) ?? 0) + 1;
		this.seq.set(img, n);
		void this.plugin.resolver.read(img).then((l) => {
			if (!this.stopped && this.seq.get(img) === n) this.plugin.quietly(img.ownerDocument, () => this.apply(img, l ? lookOf(l) : lookOfElement(img)));
		});
	}

	/** Show a change before the note has been rendered anew. */
	applyOptimistic(img: HTMLImageElement, patch: Partial<Look>): void {
		const look = { ...(this.looks.get(img) ?? { align: null, caption: "" }), ...patch };
		this.plugin.quietly(img.ownerDocument, () => this.apply(img, look));
	}

	/**
	 * Since Obsidian 1.12.4 a Live Preview image is a block widget (.image-embed) directly inside
	 * .cm-content, shrink-wrapped around the <img>, with `margin: 0 !important`. So alignment is done
	 * by moving that host box (margin-inline), and the caption lives inside the host, sized to the image.
	 *
	 * Changes only what is not already so. (May run on a section that is not attached yet.)
	 */
	private apply(img: HTMLImageElement, look: Look): void {
		this.looks.set(img, { align: look.align, caption: look.caption });
		const s = this.plugin.settings;
		const inEditor = !!img.closest(".cm-content");

		// Obsidian's container for this image. In Live Preview it is
		//   div.image-embed > (div.edit-block-button, div.image-wrapper > (img, div.image-resize-corner))
		// so it is NOT necessarily the <img>'s parent.
		const embed = img.closest<HTMLElement>(".image-embed");
		let wrapper = img.parentElement?.classList.contains("nis-figure") ? img.parentElement : null;

		const layout = classify(embed ?? wrapper ?? img);
		const kind = layout.kind;
		this.kinds.set(img, kind);
		const align = this.effectiveAlign(img, kind);
		const wrap = align === "wrap-left" || align === "wrap-right" ? align : null;
		// Wrapped images keep their caption even when text is written on the same line.
		const caption = (kind !== "inline" || !!wrap) && s.showCaptions ? look.caption : "";
		const needsHost = !!align || !!caption || kind === "row";

		// Reading view, bare <img> (external images have no container): wrap it ourselves.
		// The notice of a picture that failed to load stays with it.
		const notice = this.plugin.broken.boxOf(img);
		if (!embed && !inEditor) {
			const content = notice ? [img, notice] : [img];
			if (needsHost && !wrapper) {
				wrapper = img.ownerDocument.createElement("span");
				wrapper.className = "nis-figure";
				img.before(wrapper);
				wrapper.append(...content);
			} else if (!needsHost && wrapper) {
				wrapper.replaceWith(...content);
				wrapper = null;
			}
		}
		const host = embed ?? wrapper;
		const target = host ?? img;

		// Row alignment is applied to the line by CSS (`:has(> .nis-row-center)`).
		const rowAlign = kind === "row" ? (align === "wrap-left" ? "left" : align === "wrap-right" ? "right" : align ?? "left") : null;

		// Layout is done by CSS classes (see styles.css). Their selectors are strong enough to beat
		// Obsidian ≥ 1.12.4's `margin: 0 !important` on Live Preview blocks, yet themes can override them.
		const wanted = new Set<string>();
		if (host && needsHost) wanted.add("nis-host");
		if (!host && needsHost) wanted.add("nis-img-host");
		if (kind === "block" && needsHost && !wrap) wanted.add("nis-block");
		if (kind === "row") {
			wanted.add("nis-row-item").add(`nis-row-${rowAlign}`);
			// A line holding only a row becomes a flex row (exact widths, no whitespace gaps).
			if (layout.solo) wanted.add("nis-row-flex");
			if (layout.last) wanted.add("nis-row-last");
		} else if (align) wanted.add(`nis-align-${align}`);
		// Plain Live Preview image blocks (no settings) still start below a floated image.
		if (kind === "block" && !wrap && !needsHost && embed?.parentElement?.classList.contains("cm-content")) wanted.add("nis-clear");

		// The child of the host that holds the picture (Obsidian's .image-wrapper, or the <img>).
		let anchor: HTMLElement = img;
		if (host) while (anchor.parentElement && anchor.parentElement !== host) anchor = anchor.parentElement;
		if (notice && notice.parentElement === anchor.parentElement) anchor = notice;

		// Caption goes right after that box, inside the host. In Live Preview only inside
		// non-editable widgets, never in CodeMirror's own lines.
		const canInsert = !!host && (!inEditor || !!host.closest('[contenteditable="false"]'));
		let cap = host ? (Array.from(host.children).find((c) => c.classList.contains("nis-caption")) as HTMLElement | undefined) ?? null : null;
		if (caption && canInsert && host) {
			if (!cap) {
				cap = img.ownerDocument.createElement("span");
				cap.className = "nis-caption";
				this.watchSize(cap);
			}
			if (cap.previousElementSibling !== anchor) anchor.after(cap);
			if (cap.textContent !== caption) cap.textContent = caption;
			wanted.add("nis-has-caption");
		} else if (host) {
			cap?.remove();
			if (host.style.getPropertyValue("--nis-cap-h")) host.setCssProps({ "--nis-cap-h": "" });
		}

		if (target === img) wanted.add("nis-img");
		else setClasses(img, new Set(["nis-img"]));
		setClasses(target, wanted);
	}

	/** The image a caption belongs to. */
	imageOfCaption(cap: Element): HTMLImageElement | null {
		let prev = cap.previousElementSibling;
		if (prev?.classList.contains("nis-broken-box")) prev = prev.previousElementSibling;
		if (!prev) return null;
		return (prev.tagName === "IMG" ? prev : prev.querySelector("img")) as HTMLImageElement | null;
	}

	/** Reports a caption's height now and whenever it changes, without forcing a layout. */
	private watchSize(cap: HTMLElement): void {
		const win = cap.ownerDocument.defaultView;
		if (!win) return;
		let observer = this.captionSizes.get(win);
		if (!observer) {
			observer = new win.ResizeObserver((entries) => entries.forEach((e) => syncCaptionHeight(e.target as HTMLElement)));
			this.captionSizes.set(win, observer);
		}
		observer.observe(cap);
	}

	/** Undo everything on a page. */
	strip(doc: Document): void {
		doc.querySelectorAll(".nis-caption").forEach((c) => c.remove());
		doc.querySelectorAll<HTMLElement>(".nis-figure").forEach((w) => w.replaceWith(...Array.from(w.childNodes)));
		doc.querySelectorAll<HTMLElement>(LAYOUT_CLASSES.map((c) => "." + c).join(", ")).forEach((el) => {
			el.classList.remove(...LAYOUT_CLASSES);
			el.setCssProps({ "--nis-cap-h": "" });
		});
	}
}

/** Exactly these of our classes on the element. Touches nothing when they are there already. */
function setClasses(el: Element, wanted: Set<string>): void {
	for (const c of LAYOUT_CLASSES) if (el.classList.contains(c) !== wanted.has(c)) el.classList.toggle(c, wanted.has(c));
}

/** Keep Obsidian's own resize corner on the image corner, not below the caption. */
function syncCaptionHeight(cap: HTMLElement): void {
	const host = cap.parentElement;
	const img = cap.previousElementSibling;
	if (!host || !img || !cap.isConnected) return;
	// Distance from the image's bottom edge to the host's bottom edge (caption + its spacing).
	const h = Math.max(0, host.getBoundingClientRect().bottom - img.getBoundingClientRect().bottom);
	const v = `${Math.round(h * 100) / 100}px`;
	if (host.style.getPropertyValue("--nis-cap-h") !== v) host.setCssProps({ "--nis-cap-h": v });
}

function lookOf(link: ImageLink): Look {
	return { align: link.align, caption: isMeaningfulCaption(link.caption, link.target) ? link.caption : "" };
}

/** Fallback when the source can't be resolved: read Obsidian's alt attribute. */
function lookOfElement(img: HTMLImageElement): Look {
	const embed = img.closest(".internal-embed");
	const src = embed?.getAttribute("src") ?? img.getAttribute("src") ?? "";
	const alt = (embed ?? img).getAttribute("alt") ?? "";
	const m = parseSegments(alt && keyOf(alt) !== keyOf(src) ? alt.split(/\\?\|/) : []);
	return { align: m.align, caption: isMeaningfulCaption(m.caption, src) ? m.caption : "" };
}
