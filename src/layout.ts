import { TurnCache } from "./turn";

/** Which images on a page are pictures the plugin lays out, and how they sit in their line. */

export const IMG_SELECTOR = ".cm-content img, .markdown-rendered img, .markdown-preview-view img";
const EXCLUDE = ".nis-ui, .nis-lightbox, .cm-gutters, .metadata-container, .callout-icon, .math, mjx-container, .cm-foldPlaceholder";

/** Gap between side-by-side images (px). Size presets account for it so 2×50% / 3×33% fill a line exactly. */
const ROW_GAP = 12;
/** The gap as styled (themes may change --nis-row-gap). */
export function rowGap(doc: Document): number {
	const v = parseFloat(getComputedStyle(doc.body).getPropertyValue("--nis-row-gap"));
	return Number.isFinite(v) ? v : ROW_GAP;
}

/** An <img> with a picture in it, wherever it is: not one of CodeMirror's spacers, not an icon or a formula. */
export function isPictureElement(img: HTMLImageElement): boolean {
	return !img.classList.contains("cm-widgetBuffer") && !!img.getAttribute("src") && !img.closest(EXCLUDE);
}

/**
 * A picture we may lay out: in a Live Preview editor or in any rendered markdown (Reading view, PDF
 * export, embeds, hover previews).
 */
export function isDecoratable(el: EventTarget | null): el is HTMLImageElement {
	const img = el as HTMLImageElement | null;
	if (img?.tagName !== "IMG" || !isPictureElement(img)) return false;
	if (img.closest(".markdown-rendered, .markdown-preview-view")) return true;
	return !!img.closest(".cm-content") && !!img.closest('.workspace-leaf-content[data-type="markdown"]');
}

/** A picture that gets the interactive controls (only inside note tabs). */
export function isEligible(el: EventTarget | null): el is HTMLImageElement {
	return isDecoratable(el) && !el.closest(".hover-popover, .canvas-node") && !!el.closest('.workspace-leaf-content[data-type="markdown"]');
}

/** The picture an element belongs to: the <img> itself, or one inside the same image container (native buttons, resize corner…). */
export function imageAt(el: EventTarget | null): HTMLImageElement | null {
	if (isEligible(el)) return el;
	const img = (el as HTMLElement | null)?.closest?.(".image-embed, .nis-figure")?.querySelector("img");
	return img && isEligible(img) ? img : null;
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

/** Boxes of ours that sit beside an image without being content of the line. */
const OURS = ["cm-widgetBuffer", "nis-caption", "nis-broken-box"];

export function isImageUnit(el: Element): boolean {
	if (el.classList.contains("image-embed") || el.classList.contains("nis-figure")) return true;
	return el.tagName === "IMG" && isPictureElement(el as HTMLImageElement);
}

const hasText = (s: string | null) => /[^\s\u200b\ufeff]/.test(s ?? "");

const INLINE: Layout = { kind: "inline", solo: false, last: true };
const paragraphs = new TurnCache<Element, Map<Element, Layout>>();

/** The picture in a unit. (A unit may be wrapped or unwrapped on the way; its picture stays the same.) */
const pictureIn = (unit: Element): Element => (unit.tagName === "IMG" ? unit : unit.querySelector("img") ?? unit);

/** How the image in `unit` (its outermost container, or the image itself) sits in its line. */
export function classify(unit: HTMLElement): Layout {
	const para = unit.parentElement;
	if (!para) return INLINE;
	if (para.classList.contains("cm-content")) return { kind: "block", solo: true, last: true };
	return paragraphs.get(para, () => layoutsIn(para)).get(pictureIn(unit)) ?? INLINE;
}

function layoutsIn(para: HTMLElement): Map<Element, Layout> {
	const lines: Array<{ text: boolean; units: Element[] }> = [{ text: false, units: [] }];
	for (let n = para.firstChild; n; n = n.nextSibling) {
		const line = lines[lines.length - 1];
		if (n.nodeType === 3) {
			line.text ||= hasText(n.textContent);
			continue;
		}
		if (n.nodeType !== 1) continue;
		const el = n as Element;
		if (el.tagName === "BR") lines.push({ text: false, units: [] });
		else if (OURS.some((c) => el.classList.contains(c))) continue;
		else if (isImageUnit(el)) line.units.push(el);
		else line.text ||= hasText(el.textContent);
	}
	const solo = lines.filter((l) => l.text || l.units.length).length === 1;
	const out = new Map<Element, Layout>();
	for (const { text, units } of lines) {
		if (text) continue; // inline
		units.forEach((u, i) => out.set(pictureIn(u), { kind: units.length >= 2 ? "row" : "block", solo, last: i === units.length - 1 }));
	}
	return out;
}
