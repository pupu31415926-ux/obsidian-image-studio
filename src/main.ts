import { EditorView } from "@codemirror/view";
import { App, Component, MarkdownView, Modal, Notice, Platform, Plugin, TFile, addIcon, apiVersion } from "obsidian";
import { BrokenImages, hasFailed } from "./broken";
import { registerCursorCommands, replaceLink } from "./cursor";
import {
	type EditedImage,
	type ExportOptions,
	type LoadedPicture,
	copyCanvas,
	downloadUrl,
	editedName,
	fetchPicture,
	isPicture,
	isRemote,
	loadPicture,
	outputFormat,
	retargetText,
	uploadWithPicGo,
	vaultFileOf,
} from "./edit-image";
import { EDITOR_ICONS, ImageEditorModal } from "./editor";
import { setLanguage, t } from "./i18n";
import { LinkCheckModal, editorOf } from "./link-check";
import { Lightbox, type ViewerPicture } from "./lightbox";
import { ALIGNS, Align, ImageLink, Meta, findImageLinks, isMeaningfulCaption, keyOf, parseSegments, serialize } from "./links";
import { ImageOverlay, WRAP_ICONS } from "./overlay";
import { ImageStudioSettingTab, ImageStudioSettings, cleanSettings } from "./settings";
import { SourceResolver, linksInLines, sectionContexts, sectionLinks } from "./source";

const IMG_SELECTOR = ".cm-content img, .markdown-rendered img, .markdown-preview-view img";
const EXCLUDE =
	".nis-ui, .nis-lightbox, .cm-gutters, .metadata-container, .callout-icon, .math, mjx-container, .cm-foldPlaceholder";
/** Gap between side-by-side images (px). Size presets account for it so 2×50% / 3×33% fill a line exactly. */
export const ROW_GAP = 12;
/** The gap as styled (themes may change --nis-row-gap). */
function rowGap(): number {
	const v = parseFloat(getComputedStyle(activeDocument.body).getPropertyValue("--nis-row-gap"));
	return Number.isFinite(v) ? v : ROW_GAP;
}

/**
 * A real picture we may lay out: in a Live Preview editor or in any rendered markdown
 * (reading view, PDF export, embeds, hover previews). Not CodeMirror's invisible
 * `img.cm-widgetBuffer` spacers, math, icons…
 */
export function isDecoratable(el: EventTarget | null): el is HTMLImageElement {
	const img = el as HTMLElement | null;
	if (!img || img.tagName !== "IMG") return false;
	if (img.classList.contains("cm-widgetBuffer") || !img.getAttribute("src")) return false;
	if (img.closest(EXCLUDE)) return false;
	if (img.closest(".markdown-rendered, .markdown-preview-view")) return true;
	return !!img.closest(".cm-content") && !!img.closest('.workspace-leaf-content[data-type="markdown"]');
}

/** A picture that gets the interactive controls (only inside note tabs). */
export function isEligible(el: EventTarget | null): el is HTMLImageElement {
	if (!isDecoratable(el)) return false;
	const img = el as HTMLElement;
	if (img.closest(".hover-popover, .canvas-node")) return false;
	return !!img.closest('.workspace-leaf-content[data-type="markdown"]');
}

/** The picture an element belongs to: the <img> itself, or one inside the same image container (native buttons, resize corner…). */
export function imageAt(el: EventTarget | null): HTMLImageElement | null {
	if (isEligible(el)) return el;
	const box = (el as HTMLElement | null)?.closest?.(".image-embed, .nis-figure");
	const img = box?.querySelector("img");
	return img && isEligible(img) ? img : null;
}

/**
 * Can these page changes concern pictures? The page changes all the time (typing, hovering, menus,
 * the image editor); everything outside notes, and restyling of anything but images, is ignored.
 */
function touchesImages(records: MutationRecord[]): boolean {
	return records.some((r) => {
		const el = r.target as HTMLElement;
		if (r.type === "attributes") return el.tagName === "IMG" || el.classList.contains("internal-embed") || el.classList.contains("image-embed");
		if (el.closest(".nis-ui")) return false;
		if (el.closest(".cm-content, .markdown-rendered, .markdown-preview-view")) return true;
		return Array.from(r.addedNodes).some((n) => n.nodeType === 1 && !!(n as HTMLElement).querySelector("img"));
	});
}

/**
 * How an image sits in its line:
 *  - block:  alone on its (visual) line → can be aligned and captioned
 *  - row:    several images and nothing else on the line → side by side, each with its caption
 *  - inline: inside text (formula images, icons in headings…) → left untouched (only text-wrap applies)
 * In Reading view consecutive lines share one <p> separated by <br>, so lines are split at <br>.
 */
export type Kind = "block" | "row" | "inline";
export interface Layout {
	kind: Kind;
	/** The line is the only content of its parent (parent may become a flex row). */
	solo: boolean;
	/** Last image of its row. */
	last: boolean;
}

function isImageUnit(el: HTMLElement): boolean {
	if (el.classList.contains("image-embed") || el.classList.contains("nis-figure")) return true;
	return el.tagName === "IMG" && !!el.getAttribute("src") && !el.classList.contains("cm-widgetBuffer") && !el.closest(EXCLUDE);
}

const hasText = (s: string | null) => !!(s ?? "").replace(/[\s\u200b\ufeff]/g, "");

export function classify(unit: HTMLElement): Layout {
	const para = unit.parentElement;
	if (!para) return { kind: "inline", solo: false, last: true };
	if (para.classList.contains("cm-content")) return { kind: "block", solo: true, last: true };
	const segs: Array<{ text: boolean; units: HTMLElement[] }> = [{ text: false, units: [] }];
	for (const n of Array.from(para.childNodes)) {
		const cur = segs[segs.length - 1];
		if (n.nodeType === 3) {
			if (hasText(n.textContent)) cur.text = true;
			continue;
		}
		if (n.nodeType !== 1) continue;
		const el = n as HTMLElement;
		if (el.tagName === "BR") {
			segs.push({ text: false, units: [] });
			continue;
		}
		if (["cm-widgetBuffer", "nis-caption", "nis-broken-box"].some((c) => el.classList.contains(c))) continue;
		if (isImageUnit(el)) cur.units.push(el);
		else if (hasText(el.textContent)) cur.text = true;
	}
	const seg = segs.find((g) => g.units.includes(unit));
	if (!seg || seg.text) return { kind: "inline", solo: false, last: true };
	const nonEmpty = segs.filter((g) => g.text || g.units.length).length;
	return {
		kind: seg.units.length >= 2 ? "row" : "block",
		solo: nonEmpty === 1,
		last: seg.units[seg.units.length - 1] === unit,
	};
}

/** Applies alignment classes and captions to rendered images, based on their source links. */
class Decorator {
	private tokens = new WeakMap<HTMLImageElement, [unknown, number]>();
	private metas = new WeakMap<HTMLImageElement, Pick<Meta, "align" | "caption">>();
	private gen = 0;

	constructor(private plugin: ImageStudioPlugin) {}

	invalidateAll(): void {
		this.gen++;
	}

	scan(doc: Document): void {
		const showBroken = this.plugin.settings.showBroken;
		doc.querySelectorAll<HTMLImageElement>(IMG_SELECTOR).forEach((img) => {
			if (!isDecoratable(img)) return;
			void this.decorate(img);
			// also pictures that failed before we were listening (e.g. on startup)
			if (showBroken && hasFailed(img)) this.plugin.broken.mark(img);
		});
	}

	/**
	 * Rendered markdown (reading view sections, PDF export, embeds): decorate as soon as images
	 * appear, independent of where the output is shown.
	 */
	private renderObservers = new Set<MutationObserver>();
	private stopped = false;

	stop(): void {
		this.stopped = true;
		this.renderObservers.forEach((o) => o.disconnect());
		this.renderObservers.clear();
	}

	watchRendered(el: HTMLElement): void {
		if (this.stopped) return;
		const run = () =>
			el.querySelectorAll("img").forEach((img) => {
				// The section may not be attached yet (e.g. PDF export), so don't require a container.
				if (img.getAttribute("src") && !img.classList.contains("cm-widgetBuffer") && !img.closest(EXCLUDE))
					void this.decorate(img);
			});
		run();
		window.setTimeout(run, 0);
		const mo = new MutationObserver(run);
		mo.observe(el, { childList: true, subtree: true });
		this.renderObservers.add(mo);
		window.setTimeout(() => {
			mo.disconnect();
			this.renderObservers.delete(mo);
		}, 20000);
	}

	captionOf(img: HTMLImageElement): string {
		return this.metas.get(img)?.caption ?? "";
	}

	private kinds = new WeakMap<HTMLImageElement, Kind>();

	kindOf(img: HTMLImageElement): Kind {
		return this.kinds.get(img) ?? "block";
	}

	/** Alignment actually applied, given the image's layout kind and the default-alignment setting. */
	effectiveAlign(img: HTMLImageElement, kind: Kind = this.kindOf(img)): Align | null {
		const a = this.metas.get(img)?.align ?? null;
		if (kind === "inline") return a === "wrap-left" || a === "wrap-right" ? a : null;
		if (a) return a;
		return this.plugin.settings.defaultAlign === "center" ? "center" : null;
	}

	/** Centered blocks grow on both sides while dragging a handle. */
	resizeFactor(img: HTMLImageElement): number {
		return this.kindOf(img) === "block" && this.effectiveAlign(img) === "center" ? 2 : 1;
	}

	private async decorate(img: HTMLImageElement): Promise<void> {
		if (this.stopped) return;
		const toMeta = (link: ImageLink): Pick<Meta, "align" | "caption"> => ({
			align: link.align,
			caption: isMeaningfulCaption(link.caption, link.target) ? link.caption : "",
		});
		// Rendered sections: synchronous, from the section's own source (works for PDF export too).
		const quick = this.plugin.resolver.readRendered(img);
		const ver = quick !== undefined ? quick ?? "none" : this.plugin.resolver.versionOf(img);
		const prev = this.tokens.get(img);
		if (prev && prev[0] === ver && prev[1] === this.gen) {
			// Source unchanged – but Obsidian may have reset our classes; re-apply (no-op if intact).
			const m = this.metas.get(img);
			if (m) this.apply(img, m);
			return;
		}
		this.tokens.set(img, [ver, this.gen]);
		if (quick !== undefined) {
			this.apply(img, quick ? toMeta(quick) : this.domMeta(img));
			return;
		}
		const link = await this.plugin.resolver.read(img);
		if (this.stopped) return;
		this.apply(img, link ? toMeta(link) : this.domMeta(img));
	}

	/** Fallback when the source can't be resolved: read Obsidian's alt attribute. */
	private domMeta(img: HTMLImageElement): Pick<Meta, "align" | "caption"> {
		const embed = img.closest(".internal-embed");
		const src = embed?.getAttribute("src") ?? img.getAttribute("src") ?? "";
		let alt = (embed ? embed.getAttribute("alt") : img.getAttribute("alt")) ?? "";
		if (!alt || alt === src || keyOf(alt) === keyOf(src)) alt = "";
		const m = parseSegments(alt ? alt.split(/\\?\|/) : []);
		return { align: m.align, caption: isMeaningfulCaption(m.caption, src) ? m.caption : "" };
	}

	applyOptimistic(img: HTMLImageElement, patch: Partial<Pick<Meta, "align" | "caption">>): void {
		const cur = this.metas.get(img) ?? { align: null, caption: "" };
		this.apply(img, { ...cur, ...patch });
	}

	/**
	 * Since Obsidian 1.12.4 a Live Preview image is a block widget (.image-embed) directly inside
	 * .cm-content, shrink-wrapped around the <img>, with `margin: 0 !important`. So alignment is done
	 * by moving that host box (margin-inline), and the caption lives inside the host, sized to the image.
	 */
	private apply(img: HTMLImageElement, meta: Pick<Meta, "align" | "caption">): void {
		// (may run on a not-yet-attached section, e.g. during PDF export)
		this.metas.set(img, { align: meta.align, caption: meta.caption });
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
		const caption = (kind !== "inline" || !!wrap) && s.showCaptions ? meta.caption : "";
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
		// toggle, not add: adding a class that is already there still counts as a change of the page, and
		// the page observer would call for the next scan, and so on without end
		img.classList.toggle("nis-img", true);
		const plainLpBlock = kind === "block" && !wrap && !needsHost && !!embed?.parentElement?.classList.contains("cm-content");
		const classes: Record<string, boolean> = {
			"nis-host": !!host && needsHost,
			"nis-img-host": !host && needsHost,
			"nis-block": kind === "block" && needsHost && !wrap,
			"nis-row-item": kind === "row",
			// A line holding only a row becomes a flex row (exact widths, no whitespace gaps).
			"nis-row-flex": kind === "row" && layout.solo,
			"nis-row-last": kind === "row" && layout.last,
			// Plain Live Preview image blocks (no settings) still start below a floated image.
			"nis-clear": plainLpBlock,
		};
		for (const a of ALIGNS) classes[`nis-align-${a}`] = kind !== "row" && a === align;
		for (const a of ["left", "center", "right"]) classes[`nis-row-${a}`] = rowAlign === a;
		for (const [c, on] of Object.entries(classes)) target.classList.toggle(c, on);
		if (host) {
			for (const a of ALIGNS) img.classList.toggle(`nis-align-${a}`, false);
			img.classList.toggle("nis-img-host", false);
		}

		// The child of the host that holds the picture (Obsidian's .image-wrapper, or the <img>).
		let anchor: HTMLElement = img;
		if (host) while (anchor.parentElement && anchor.parentElement !== host) anchor = anchor.parentElement;
		if (notice && notice.parentElement === anchor.parentElement) anchor = notice;

		// Caption goes right after that box, inside the host. In Live Preview only inside
		// non-editable widgets, never in CodeMirror's own lines.
		const canInsert =
			!!host && (!inEditor || host.getAttribute("contenteditable") === "false" || !!host.closest('[contenteditable="false"]'));
		let cap = host ? (Array.from(host.children).find((c) => c.classList.contains("nis-caption")) as HTMLElement | undefined) ?? null : null;
		if (caption && canInsert && host) {
			if (!cap) {
				cap = img.ownerDocument.createElement("span");
				cap.className = "nis-caption";
				// reports the height now and whenever it changes, without forcing a layout here
				this.capObserver?.observe(cap);
			}
			if (cap.previousElementSibling !== anchor) anchor.after(cap);
			if (cap.textContent !== caption) cap.textContent = caption;
			host.classList.toggle("nis-has-caption", true);
		} else {
			if (cap) {
				this.capObserver?.unobserve(cap);
				cap.remove();
			}
			if (host) {
				host.classList.toggle("nis-has-caption", false);
				if (host.style.getPropertyValue("--nis-cap-h")) host.setCssProps({ "--nis-cap-h": "" });
			}
		}
	}

	/** The image a caption belongs to. */
	imageOfCaption(cap: Element): HTMLImageElement | null {
		let prev = cap.previousElementSibling;
		if (prev?.classList.contains("nis-broken-box")) prev = prev.previousElementSibling;
		if (!prev) return null;
		return (prev.tagName === "IMG" ? prev : prev.querySelector("img")) as HTMLImageElement | null;
	}

	/** Keep Obsidian's own resize corner on the image corner, not below the caption. */
	private capObserver: ResizeObserver | null =
		typeof ResizeObserver !== "undefined"
			? new ResizeObserver((entries) => entries.forEach((e) => this.syncCaptionHeight(e.target as HTMLElement)))
			: null;

	private syncCaptionHeight(cap: HTMLElement): void {
		const host = cap.parentElement;
		if (!host || !cap.isConnected) return;
		const img = cap.previousElementSibling;
		if (!img) return;
		// Distance from the image's bottom edge to the host's bottom edge (caption + its spacing).
		const h = Math.max(0, host.getBoundingClientRect().bottom - img.getBoundingClientRect().bottom);
		const v = `${Math.round(h * 100) / 100}px`;
		if (host.style.getPropertyValue("--nis-cap-h") !== v) host.setCssProps({ "--nis-cap-h": v });
	}

	strip(doc: Document): void {
		this.capObserver?.disconnect();
		doc.querySelectorAll(".nis-caption").forEach((c) => c.remove());
		doc.querySelectorAll<HTMLElement>(".nis-figure").forEach((w) => w.replaceWith(...Array.from(w.childNodes)));
		const cls = ["nis-img", "nis-host", "nis-img-host", "nis-has-caption", "nis-row-item", "nis-row-flex", "nis-row-last", "nis-block", "nis-clear", "nis-row-left", "nis-row-center", "nis-row-right", ...ALIGNS.map((a) => `nis-align-${a}`)];
		doc.querySelectorAll<HTMLElement>(cls.map((c) => "." + c).join(", ")).forEach((el) => {
			el.classList.remove(...cls);
			el.setCssProps({ "--nis-cap-h": "" });
		});
	}
}

/** Width / height in px, locked to the image's aspect ratio. Only the width is stored in the link. */
class SizeModal extends Modal {
	constructor(
		app: App,
		private natural: { w: number; h: number },
		private current: { w: number; h: number },
		private lineWidth: number,
		private onSubmit: (width: number | null) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText(t("sizeTitle"));
		this.modalEl.addClass("nis-size-modal");
		const doc = contentEl.ownerDocument;
		const ratio = this.natural.h / this.natural.w;

		const row = doc.createElement("div");
		row.className = "nis-size-row";
		const field = (label: string, value: number) => {
			const wrap = doc.createElement("label");
			wrap.className = "nis-size-field";
			const span = doc.createElement("span");
			span.textContent = label;
			const input = doc.createElement("input");
			input.type = "number";
			input.min = "1";
			input.step = "1";
			input.value = String(Math.round(value));
			const unit = doc.createElement("span");
			unit.className = "nis-size-unit";
			unit.textContent = "px";
			wrap.append(span, input, unit);
			row.appendChild(wrap);
			return input;
		};
		const wIn = field(t("width"), this.current.w);
		const lock = doc.createElement("span");
		lock.className = "nis-size-lock";
		lock.textContent = "⇄";
		lock.setAttribute("aria-label", t("keepRatio"));
		row.insertBefore(lock, row.lastChild);
		const hIn = field(t("height"), this.current.h);
		contentEl.appendChild(row);

		wIn.addEventListener("input", () => {
			const w = parseFloat(wIn.value);
			if (w > 0) hIn.value = String(Math.round(w * ratio));
		});
		hIn.addEventListener("input", () => {
			const h = parseFloat(hIn.value);
			if (h > 0) wIn.value = String(Math.round(h / ratio));
		});

		const info = doc.createElement("div");
		info.className = "nis-size-info";
		info.textContent = `${t("original")}: ${this.natural.w} × ${this.natural.h} px · ${t("lineWidth")}: ${Math.round(this.lineWidth)} px`;
		contentEl.appendChild(info);

		const presets = doc.createElement("div");
		presets.className = "nis-size-presets";
		// n images of 1/n line width + (n-1) gaps fill the line exactly: w = p·W − (1−p)·gap
		for (const [label, p] of [["25%", 1 / 4], ["33%", 1 / 3], ["50%", 1 / 2], ["75%", 3 / 4], ["100%", 1]] as const) {
			const b = doc.createElement("button");
			b.textContent = label;
			b.setAttribute("aria-label", `${label} ${t("lineWidth")}`);
			b.addEventListener("click", () => {
				const w = Math.floor(p * this.lineWidth - (1 - p) * rowGap());
				wIn.value = String(w);
				hIn.value = String(Math.round(w * ratio));
			});
			presets.appendChild(b);
		}
		contentEl.appendChild(presets);

		const buttons = doc.createElement("div");
		buttons.className = "modal-button-container";
		const mk = (label: string, cls: string, fn: () => void) => {
			const b = doc.createElement("button");
			b.textContent = label;
			if (cls) b.className = cls;
			b.addEventListener("click", fn);
			buttons.appendChild(b);
		};
		const submit = () => {
			const w = Math.round(parseFloat(wIn.value));
			if (!(w > 0)) return;
			this.close();
			this.onSubmit(w);
		};
		mk(t("resetSize"), "", () => {
			this.close();
			this.onSubmit(null);
		});
		mk(t("cancel"), "", () => this.close());
		mk(t("apply"), "mod-cta", submit);
		contentEl.appendChild(buttons);

		for (const input of [wIn, hIn]) {
			input.addEventListener("keydown", (e) => {
				if (e.key === "Enter" && !e.isComposing) {
					e.preventDefault();
					submit();
				}
			});
		}
		window.setTimeout(() => {
			wIn.focus();
			wIn.select();
		}, 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

class CaptionModal extends Modal {
	constructor(
		app: App,
		private initial: string,
		private onSubmit: (caption: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, titleEl } = this;
		titleEl.setText(t("captionTitle"));
		this.modalEl.addClass("nis-caption-modal");
		const doc = contentEl.ownerDocument;
		const input = doc.createElement("input");
		input.type = "text";
		input.className = "nis-caption-input";
		input.placeholder = t("captionPlaceholder");
		input.value = this.initial;
		contentEl.appendChild(input);

		const row = doc.createElement("div");
		row.className = "modal-button-container";
		const mk = (label: string, cls: string, fn: () => void) => {
			const b = doc.createElement("button");
			b.textContent = label;
			if (cls) b.className = cls;
			b.addEventListener("click", fn);
			row.appendChild(b);
		};
		const submit = (v: string) => {
			this.close();
			this.onSubmit(v.replace(/\s*\|\s*/g, " / ").trim());
		};
		if (this.initial) mk(t("remove"), "mod-warning", () => submit(""));
		mk(t("cancel"), "", () => this.close());
		mk(t("save"), "mod-cta", () => submit(input.value));
		contentEl.appendChild(row);

		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && !e.isComposing) {
				e.preventDefault();
				submit(input.value);
			}
		});
		window.setTimeout(() => {
			input.focus();
			input.select();
		}, 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export default class ImageStudioPlugin extends Plugin {
	settings!: ImageStudioSettings;
	resolver!: SourceResolver;
	overlay!: ImageOverlay;
	decorator!: Decorator;
	lightbox!: Lightbox;
	broken!: BrokenImages;
	/** Every window's document, with the listeners registered on it. */
	private docs = new Map<Document, Component>();
	private scanTimer: number | null = null;
	private lastX = -1;
	private lastY = -1;
	private lastDoc: Document = activeDocument;

	async onload(): Promise<void> {
		await this.loadSettings();
		for (const [name, svg] of Object.entries({ ...WRAP_ICONS, ...EDITOR_ICONS })) addIcon(name, svg);
		this.resolver = new SourceResolver(this.app);
		this.lightbox = new Lightbox();
		this.overlay = new ImageOverlay(this);
		this.decorator = new Decorator(this);
		this.broken = new BrokenImages(this);
		this.addSettingTab(new ImageStudioSettingTab(this.app, this));

		// Remember which file/section rendered content comes from (reading view, transclusions).
		this.registerMarkdownPostProcessor((el, ctx) => {
			el.dataset.nisPath = ctx.sourcePath;
			sectionContexts.set(el, ctx);
			// Capture this section's own source now, so captions/alignment also work where the DOM
			// isn't in a note tab (PDF export) and don't depend on later line shifts.
			const info = ctx.getSectionInfo(el);
			const links = info ? linksInLines(info.text, info.lineStart, info.lineEnd) : [];
			if (info) sectionLinks.set(el, links);
			// most sections have no picture and need no attention
			if (links.length || el.querySelector("img, .internal-embed")) this.decorator.watchRendered(el);
		});
		this.registerEditorExtension([
			this.broken.extension,
			// a link can change without its picture being drawn anew (undo, find and replace…)
			EditorView.updateListener.of((u) => {
				if (u.docChanged) this.scheduleScan();
			}),
		]);

		this.attachDocument(activeDocument);
		this.registerEvent(this.app.workspace.on("window-open", (_w, win) => this.attachDocument(win.document)));
		this.registerEvent(this.app.workspace.on("window-close", (_w, win) => this.detachDocument(win.document)));
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (f instanceof TFile) this.resolver.invalidate(f.path);
				this.scheduleScan();
			}),
		);
		this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleScan()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.overlay.hide()));

		this.addCommand({
			id: "view-images-in-note",
			name: t("viewAll"),
			checkCallback: (checking) => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (!view) return false;
				if (!checking) {
					const pictures = this.picturesOf(view);
					if (!pictures.length) new Notice(t("noImages"));
					else this.lightbox.open(view.contentEl.ownerDocument, pictures, 0);
				}
				return true;
			},
		});

		this.addCommand({
			id: "check-image-links",
			name: t("cmdCheckLinks"),
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveViewOfType(MarkdownView)?.file;
				if (!file) return false;
				if (!checking) new LinkCheckModal(this, file).open();
				return true;
			},
		});
		registerCursorCommands(this);

		this.app.workspace.onLayoutReady(() => {
			// windows that were open before the plugin was
			this.app.workspace.iterateAllLeaves((leaf) => this.attachDocument(leaf.view.containerEl.ownerDocument));
			this.scheduleScan();
		});
	}

	onunload(): void {
		this.decorator?.stop();
		this.overlay?.destroy();
		this.lightbox?.close();
		this.docs.forEach((_listeners, d) => {
			this.decorator?.strip(d);
			this.broken?.stripAll(d);
			d.body.classList.remove("nis-resizing");
			d.body.setCssProps({ "--nis-wrap-gap-x": "", "--nis-wrap-gap-y": "" });
		});
		if (this.scanTimer != null) window.clearTimeout(this.scanTimer);
	}

	async loadSettings(): Promise<void> {
		this.settings = cleanSettings(await this.loadData());
		setLanguage(this.settings.language);
		this.languageApplied = this.settings.language;
	}

	/** data.json was changed from outside (Obsidian Sync, another device): use it instead of overwriting it later. */
	async onExternalSettingsChange(): Promise<void> {
		this.settings = cleanSettings(await this.loadData());
		this.applySettings();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.applySettings();
	}

	private applySettings(): void {
		if (!this.settings.showBroken) this.docs.forEach((_listeners, d) => this.broken.stripAll(d));
		this.applyLanguage();
		this.applySpacing();
		this.decorator.invalidateAll();
		this.scheduleScan();
	}

	/** Text-wrap spacing from settings → CSS variables on every window's <body> (styles.css uses them). */
	private applySpacing(): void {
		const props = {
			"--nis-wrap-gap-x": `${this.settings.wrapGapX}px`,
			"--nis-wrap-gap-y": `${this.settings.wrapGapY}px`,
		};
		this.docs.forEach((_listeners, d) => d.body?.setCssProps(props));
	}

	/** Switch the interface language: rebuild the hover toolbar so its labels follow. */
	private applyLanguage(): void {
		const before = this.languageApplied;
		setLanguage(this.settings.language);
		this.languageApplied = this.settings.language;
		if (before === this.settings.language || !this.overlay) return;
		this.overlay.destroy();
		this.overlay = new ImageOverlay(this);
	}
	private languageApplied: string | undefined;

	private attachDocument(doc: Document): void {
		if (this.docs.has(doc)) return;
		const listeners = this.addChild(new Component());
		this.docs.set(doc, listeners);
		this.applySpacing();
		const win = doc.defaultView ?? window;

		listeners.registerDomEvent(doc, "mouseover", (e: MouseEvent) => {
			if (this.overlay.dragging) return;
			const img = imageAt(e.target);
			if (img) this.overlay.show(img);
		});

		listeners.registerDomEvent(doc, "mousemove", (e: MouseEvent) => {
			this.lastX = e.clientX;
			this.lastY = e.clientY;
			this.lastDoc = doc;
			const o = this.overlay;
			if (o.dragging || !o.img) return;
			if (!o.img.isConnected) {
				o.hide();
				this.reacquire();
			} else if (!o.hitTest(e.clientX, e.clientY)) {
				o.hide();
			}
		});

		listeners.registerDomEvent(doc, "mouseleave", () => this.overlay.hide());

		// Touch devices have no hover: tap an image to show its controls.
		listeners.registerDomEvent(
			doc,
			"pointerdown",
			(e: PointerEvent) => {
				if (e.pointerType !== "touch" && !Platform.isMobile) return;
				const target = e.target as HTMLElement;
				if (target.closest?.(".nis-ui")) return;
				if (isEligible(target)) this.overlay.show(target);
				else this.overlay.hide();
			},
			{ capture: true },
		);

		listeners.registerDomEvent(
			doc,
			"dblclick",
			(e: MouseEvent) => {
				if (!this.settings.dblClickZoom || !isEligible(e.target)) return;
				e.preventDefault();
				e.stopPropagation();
				void this.openLightbox(e.target);
			},
			{ capture: true },
		);

		// Click a caption to edit it (like Notion).
		listeners.registerDomEvent(
			doc,
			"click",
			(e: MouseEvent) => {
				const cap = (e.target as HTMLElement)?.closest?.(".nis-caption");
				const img = cap ? this.decorator.imageOfCaption(cap) : null;
				if (!cap || !isEligible(img)) return;
				e.preventDefault();
				e.stopPropagation();
				void this.editCaption(img);
			},
			{ capture: true },
		);

		// online pictures that fail to load get a notice with the address and what to do
		listeners.registerDomEvent(
			doc,
			"error",
			(e: Event) => {
				if (!isDecoratable(e.target) || !isRemote(e.target.getAttribute("src") ?? "")) return;
				this.broken.mark(e.target);
				this.scheduleScan();
			},
			{ capture: true },
		);
		listeners.registerDomEvent(
			doc,
			"load",
			(e: Event) => {
				const img = e.target as HTMLElement;
				if (img?.tagName !== "IMG" || !img.classList.contains("nis-broken-img")) return;
				this.broken.unmark(img as HTMLImageElement);
				this.scheduleScan();
			},
			{ capture: true },
		);

		listeners.registerDomEvent(doc, "scroll", () => this.overlay.position(), { capture: true, passive: true });
		listeners.registerDomEvent(win, "resize", () => this.overlay.position());

		const mo = new MutationObserver((records) => {
			if (this.scanTimer == null && touchesImages(records)) this.scheduleScan();
		});
		mo.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["alt", "src", "class"] });
		listeners.register(() => mo.disconnect());
		this.scheduleScan();
	}

	/** A window was closed: let go of it. */
	private detachDocument(doc: Document): void {
		const listeners = this.docs.get(doc);
		if (!listeners) return;
		if (this.overlay.img?.ownerDocument === doc) this.overlay.hide();
		this.docs.delete(doc);
		this.removeChild(listeners);
	}

	scheduleScan(): void {
		if (this.scanTimer != null) return;
		this.scanTimer = window.setTimeout(() => {
			this.scanTimer = null;
			this.docs.forEach((_listeners, d) => {
				if (d.body) this.decorator.scan(d);
			});
			this.broken.syncEditors();
			if (this.overlay.img) this.overlay.position();
		}, 120);
	}

	/** After a re-render the hovered <img> is replaced; pick up the new one under the pointer. */
	reacquire(): void {
		if (this.lastX < 0) return;
		const img = imageAt(this.lastDoc.elementFromPoint(this.lastX, this.lastY));
		if (img) this.overlay.show(img);
	}

	reacquireSoon(): void {
		[60, 250, 600].forEach((ms) =>
			window.setTimeout(() => {
				if (!this.overlay.img || !this.overlay.img.isConnected) this.reacquire();
				else this.overlay.position();
			}, ms),
		);
	}

	async updateImage(img: HTMLImageElement, change: (meta: Meta, link: ImageLink) => Meta): Promise<boolean> {
		const res = await this.resolver.update(img, change);
		if (res == null) {
			new Notice(t("notFound"));
			return false;
		}
		this.scheduleScan();
		return true;
	}

	maxWidthFor(img: HTMLImageElement): number {
		const c = img.closest<HTMLElement>(
			"td, th, .callout-content, .markdown-embed-content, .cm-line, .markdown-preview-sizer, .cm-content, .markdown-preview-view",
		);
		if (!c) return img.getBoundingClientRect().width;
		const cs = getComputedStyle(c);
		const w = c.clientWidth - parseFloat(cs.paddingLeft || "0") - parseFloat(cs.paddingRight || "0");
		return Math.max(this.settings.minWidth, Math.floor(w));
	}

	/**
	 * Every picture of a note, in order, from its links. (The page itself only holds those near the
	 * visible part of the note.)
	 */
	private picturesOf(view: MarkdownView): Array<ViewerPicture & { from: number }> {
		const path = view.file?.path ?? "";
		const out: Array<ViewerPicture & { from: number }> = [];
		for (const link of findImageLinks(view.getViewData())) {
			if (!isPicture(this, link, path)) continue;
			let src = isRemote(link.target) ? downloadUrl(link.target) : link.target;
			if (!/^[a-z][a-z0-9+.-]+:/i.test(src)) {
				const file = vaultFileOf(this, link, path);
				if (!file) continue;
				src = this.app.vault.getResourcePath(file);
			}
			out.push({ src, caption: isMeaningfulCaption(link.caption, link.target) ? link.caption : "", from: link.from });
		}
		return out;
	}

	async openLightbox(img: HTMLImageElement): Promise<void> {
		const own = { src: img.currentSrc || img.src, caption: this.decorator.captionOf(img) };
		const view = img.closest(".markdown-embed") ? null : this.resolver.findView(img);
		const link = view ? await this.resolver.read(img) : null;
		const pictures = view && link ? this.picturesOf(view) : [];
		const index = pictures.findIndex((p) => p.from === link?.from);
		this.overlay.hide();
		// what the page shows is certain; the note's other pictures come from their links
		if (index < 0) this.lightbox.open(img.ownerDocument, [own], 0);
		else {
			pictures[index] = { ...pictures[index], src: own.src };
			this.lightbox.open(img.ownerDocument, pictures, index);
		}
	}

	/**
	 * Show a committed width the way Obsidian does (the <img width> attribute) and drop any inline
	 * size left from dragging, so later resizes — ours or Obsidian's own corner — are never blocked.
	 */
	setDisplayedWidth(img: HTMLImageElement, width: number | null): void {
		if (width == null) img.removeAttribute("width");
		else img.setAttribute("width", String(width));
		img.removeAttribute("height");
		img.classList.remove("nis-dragging-img");
		img.setCssStyles({ width: "" });
	}

	/** Commit a new width: display it at once, then write it to the link. */
	async commitWidth(img: HTMLImageElement, width: number | null): Promise<void> {
		this.setDisplayedWidth(img, width);
		await this.updateImage(img, (m) => ({ ...m, width, height: null }));
		this.reacquireSoon();
	}

	/** The size dialog: width / height locked to the picture's proportions (null = reset). */
	promptSize(natural: { w: number; h: number }, current: { w: number; h: number }, lineWidth: number, onSubmit: (width: number | null) => void): void {
		new SizeModal(this.app, natural, current, lineWidth, onSubmit).open();
	}

	promptCaption(initial: string, onSubmit: (caption: string) => void): void {
		new CaptionModal(this.app, initial, onSubmit).open();
	}

	editSize(img: HTMLImageElement): void {
		const r = img.getBoundingClientRect();
		const natural = {
			w: img.naturalWidth || Math.round(r.width) || 1,
			h: img.naturalHeight || Math.round(r.height) || 1,
		};
		this.promptSize(natural, { w: r.width, h: r.height }, this.maxWidthFor(img), (width) => {
			void this.commitWidth(img, width);
		});
	}

	async editCaption(img: HTMLImageElement): Promise<void> {
		const link = await this.resolver.read(img);
		if (!link) {
			new Notice(t("notFound"));
			return;
		}
		const initial = isMeaningfulCaption(link.caption, link.target) ? link.caption : "";
		this.promptCaption(initial, (caption) => {
			void this.updateImage(img, (m) => ({ ...m, caption })).then((ok) => {
				if (ok) this.decorator.applyOptimistic(img, { caption });
			});
		});
	}

	/**
	 * Copy the picture to the clipboard as PNG. A displayed online picture cannot be read back (the
	 * browser forbids reading pixels from another site), so online pictures are downloaded first.
	 */
	async copyImage(img: HTMLImageElement): Promise<void> {
		const src = img.currentSrc || img.getAttribute("src") || "";
		try {
			let canvas: HTMLCanvasElement;
			if (isRemote(src)) canvas = (await fetchPicture(img.ownerDocument, src)).canvas;
			else {
				canvas = img.ownerDocument.createElement("canvas");
				canvas.width = img.naturalWidth || img.width;
				canvas.height = img.naturalHeight || img.height;
				canvas.getContext("2d")!.drawImage(img, 0, 0);
			}
			await copyCanvas(canvas);
			new Notice(t("copied"));
		} catch (err) {
			console.error("Image Studio: copy failed", err);
			new Notice(t("copyFailed"));
		}
	}

	/**
	 * Edit the picture itself (crop, rotate, annotate). The result is saved as a NEW image — uploaded
	 * through PicGo for online images, or written beside the original for vault images — and the link is
	 * pointed at it, keeping alignment, caption and width. The original is left untouched.
	 */
	async editImage(img: HTMLImageElement): Promise<void> {
		const link = await this.resolver.read(img);
		if (!link) {
			new Notice(t("notFound"));
			return;
		}
		const sourcePath = this.resolver.sourcePathOf(img);
		await this.openEditor(link, sourcePath, img, (newTarget) => this.retarget(img, link, newTarget, sourcePath));
	}

	/** Format, quality and size limit for saving an edited picture (from the settings and its file type). */
	exportOptionsFor(target: string, mime = ""): ExportOptions {
		const s = this.settings;
		return {
			...outputFormat(target, s.outputFormat, mime),
			quality: Math.min(100, Math.max(10, s.outputQuality)) / 100,
			maxEdge: parseInt(String(s.maxEdge), 10) || 0,
		};
	}

	/**
	 * Open the image editor for a link. Saving creates a new picture (uploaded with PicGo for online
	 * images, written beside the original for vault images); `relink` then points the link at it.
	 */
	async openEditor(link: ImageLink, sourcePath: string, img: HTMLImageElement | null, relink: (newTarget: string) => Promise<void>): Promise<void> {
		const target = link.target;
		const remote = isRemote(target);
		const loading = new Notice(t("loadingImage"), 0);
		let picture: LoadedPicture;
		try {
			picture = await loadPicture(this, link, sourcePath, img, img?.ownerDocument ?? activeDocument);
		} catch (err) {
			console.error("Image Studio: could not load", remote ? downloadUrl(target) : target, err);
			new Notice(t("loadFailed"));
			return;
		} finally {
			loading.hide();
		}
		new ImageEditorModal(
			this.app,
			picture.canvas,
			this.exportOptionsFor(target, picture.mime),
			this.settings.editorPrefs,
			(prefs) => {
				this.settings.editorPrefs = prefs;
				void this.saveData(this.settings);
			},
			async (image, setStatus) => {
				const name = editedName(target, image.ext);
				let newTarget: string;
				if (remote) {
					setStatus(t("uploading"));
					newTarget = await uploadWithPicGo(this, image, name);
				} else {
					setStatus(t("saving"));
					newTarget = await this.saveBeside(link, image, name, sourcePath);
				}
				await relink(newTarget);
				new Notice(t("edited"));
			},
		).open();
	}

	/** Write an edited vault image next to the original; returns the link target to use. */
	private async saveBeside(link: ImageLink, image: EditedImage, name: string, sourcePath: string): Promise<string> {
		const original = vaultFileOf(this, link, sourcePath);
		if (!original) throw new Error(t("notFound"));
		const folder = original.parent && !original.parent.isRoot() ? `${original.parent.path}/` : "";
		await this.app.vault.createBinary(`${folder}${name}`, image.data);
		return retargetText(link, name);
	}

	/** Point the image's link at the edited image (falls back to a text match if the view re-rendered). */
	private async retarget(img: HTMLImageElement, link: ImageLink, newTarget: string, sourcePath: string): Promise<void> {
		const done = img.isConnected ? await this.resolver.update(img, (m) => m, newTarget) : null;
		if (done != null) return;
		const file = this.app.vault.getAbstractFileByPath(sourcePath);
		const note = file instanceof TFile ? file : null;
		const editor = note ? editorOf(this.app, note)?.editor ?? null : null;
		await replaceLink(this, editor, note, link, serialize(link, link, newTarget));
	}

	async copyEmbed(img: HTMLImageElement): Promise<void> {
		const link = await this.resolver.read(img);
		if (!link) {
			new Notice(t("notFound"));
			return;
		}
		await navigator.clipboard.writeText(serialize(link, link));
		new Notice(t("linkCopied"));
	}

	/** DOM + style snapshot of an image, for diagnosing layout differences between Obsidian versions. */
	async copyDebugInfo(img: HTMLImageElement): Promise<void> {
		const out: string[] = [];
		const view = this.resolver.findView(img);
		const platform = Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : Platform.isMobile ? "mobile" : "?";
		out.push(`Image Studio ${this.manifest?.version ?? "?"} · Obsidian API ${apiVersion ?? "?"} · ${platform}`);
		out.push(`mode: ${view?.getMode() ?? "?"}${img.closest(".is-live-preview") ? " (live preview)" : ""}`);
		try {
			const link = await this.resolver.read(img);
			out.push(`link: ${link ? serialize(link, link) : "(not found)"}`);
			out.push(`meta: align=${link?.align ?? "-"} caption=${JSON.stringify(link?.caption ?? "")} width=${link?.width ?? "-"}`);
		} catch (e) {
			out.push(`link: error ${String(e)}`);
		}
		out.push("", "ancestors (img → root):");
		let el: HTMLElement | null = img;
		for (let depth = 0; el && depth < 12; depth++) {
			const cs = getComputedStyle(el);
			const attrs = ["src", "alt", "width", "contenteditable"]
				.filter((a) => el!.hasAttribute(a))
				.map((a) => `${a}="${(el!.getAttribute(a) ?? "").slice(0, 40)}"`)
				.join(" ");
			out.push(
				`  ${el.tagName.toLowerCase()}${el.classList.length ? "." + Array.from(el.classList).join(".") : ""} ${attrs}`.replace(/\s+$/, "") +
					`  {display:${cs.display}; width:${cs.width}; margin:${cs.margin}; position:${cs.position}}`,
			);
			if (el.matches(".cm-content, .markdown-preview-sizer, .markdown-preview-view")) break;
			el = el.parentElement;
		}
		const host = img.closest(".image-embed, .nis-figure") ?? img.parentElement;
		if (host) {
			const html = host.outerHTML
				.replace(/(src|srcset)="([^"]{0,40})[^"]*"/g, '$1="$2…"')
				.replace(/<svg[\s\S]*?<\/svg>/g, "<svg/>");
			out.push("", "host HTML:", html.slice(0, 2500));
		}
		const text = out.join("\n");
		try {
			await navigator.clipboard.writeText(text);
			new Notice(t("debugCopied"));
		} catch {
			new Notice(t("copyFailed"));
		}
	}

	async openOriginal(img: HTMLImageElement): Promise<void> {
		const link = await this.resolver.read(img);
		const embedSrc = img.closest(".internal-embed")?.getAttribute("src");
		const target = embedSrc ?? link?.target ?? "";
		if (/^https?:/i.test(target)) {
			window.open(target);
			return;
		}
		let path = target;
		try {
			path = decodeURIComponent(target);
		} catch {
			/* keep */
		}
		if (!path) return;
		await this.app.workspace.openLinkText(path, this.resolver.sourcePathOf(img), "tab");
	}
}
