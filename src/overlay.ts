import { Menu, setIcon } from "obsidian";
import { t } from "./i18n";
import { ALIGNS, Align } from "./links";
import type ImageStudioPlugin from "./main";

interface Rect {
	left: number;
	top: number;
	right: number;
	bottom: number;
	width: number;
	height: number;
}

function intersect(a: Rect, b: Rect): Rect {
	const left = Math.max(a.left, b.left);
	const top = Math.max(a.top, b.top);
	const right = Math.min(a.right, b.right);
	const bottom = Math.min(a.bottom, b.bottom);
	return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

const ALIGN_ICON: Record<Align, string> = {
	left: "align-left",
	center: "align-center",
	right: "align-right",
	"wrap-left": "nis-wrap-left",
	"wrap-right": "nis-wrap-right",
};
const ALIGN_LABEL: Record<Align, "alignLeft" | "alignCenter" | "alignRight" | "wrapLeft" | "wrapRight"> = {
	left: "alignLeft",
	center: "alignCenter",
	right: "alignRight",
	"wrap-left": "wrapLeft",
	"wrap-right": "wrapRight",
};

/** Custom toolbar icons (100×100 viewBox), registered with Obsidian's addIcon. */
export const WRAP_ICONS: Record<string, string> = {
	"nis-wrap-left":
		'<rect x="8" y="16" width="38" height="38" rx="5" fill="none" stroke="currentColor" stroke-width="8"/>' +
		'<path d="M58 20h34M58 37h34M58 54h34M8 74h84M8 90h60" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>',
	"nis-wrap-right":
		'<rect x="54" y="16" width="38" height="38" rx="5" fill="none" stroke="currentColor" stroke-width="8"/>' +
		'<path d="M8 20h34M8 37h34M8 54h34M8 74h84M32 90h60" fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"/>',
};

/**
 * One floating layer, positioned over whichever image is hovered.
 * It lives outside the editor DOM so it never disturbs CodeMirror or the reading view.
 */
export class ImageOverlay {
	img: HTMLImageElement | null = null;
	dragging = false;
	private el: HTMLDivElement;
	private handles: HTMLDivElement[] = [];
	private toolbar: HTMLDivElement;
	private badge: HTMLDivElement;
	private alignBtns = {} as Record<Align, HTMLButtonElement>;
	private currentAlign: Align | null = null;
	private stateSeq = 0;

	constructor(private plugin: ImageStudioPlugin) {
		const doc = activeDocument;
		this.el = doc.createElement("div");
		this.el.className = "nis-ui nis-overlay nis-hidden";

		for (const side of ["left", "right"] as const) {
			const h = doc.createElement("div");
			h.className = `nis-handle nis-handle-${side}`;
			h.setAttribute("aria-label", t("resizeHint"));
			h.addEventListener("pointerdown", (e) => this.startResize(e, side, h));
			this.el.appendChild(h);
			this.handles.push(h);
		}

		this.toolbar = doc.createElement("div");
		this.toolbar.className = "nis-toolbar";
		const btn = (icon: string, label: string, fn: (e: MouseEvent) => void) => {
			const b = doc.createElement("button");
			b.className = "nis-tb-btn";
			b.setAttribute("aria-label", label);
			setIcon(b, icon);
			b.addEventListener("pointerdown", (e) => e.stopPropagation());
			b.addEventListener("click", (e) => {
				e.preventDefault();
				e.stopPropagation();
				fn(e);
			});
			this.toolbar.appendChild(b);
			return b;
		};
		const sep = () => {
			const el = doc.createElement("span");
			el.className = "nis-tb-sep";
			this.toolbar.appendChild(el);
		};
		for (const a of ALIGNS) {
			if (a === "wrap-left") sep();
			this.alignBtns[a] = btn(ALIGN_ICON[a], t(ALIGN_LABEL[a]), () => void this.setAlign(a));
		}
		sep();
		btn("type", t("caption"), () => {
			if (this.img) void this.plugin.editCaption(this.img);
		});
		btn("pencil", t("edit"), () => {
			if (this.img) void this.plugin.editImage(this.img);
		});
		btn("ruler", t("size"), () => {
			if (this.img) this.plugin.editSize(this.img);
		});
		btn("more-horizontal", t("more"), (e) => this.openMenu(e));
		this.el.appendChild(this.toolbar);

		this.badge = doc.createElement("div");
		this.badge.className = "nis-badge";
		this.el.appendChild(this.badge);

		doc.body.appendChild(this.el);
	}

	destroy(): void {
		this.stopTracking();
		this.el.remove();
	}

	show(img: HTMLImageElement): void {
		if (this.dragging) return;
		const s = this.plugin.settings;
		if (!s.enableResize && !s.showToolbar) return;
		// Tiny inline pictures (formula images, icons) don't get controls.
		const r = img.getBoundingClientRect();
		if (r.width < 40 || r.height < 24) return;
		if (img.ownerDocument !== this.el.ownerDocument) {
			this.stopTracking(); // it follows the frames of the window it was in
			img.ownerDocument.body.appendChild(this.el);
		}
		const changed = this.img !== img;
		this.img = img;
		this.el.classList.remove("nis-hidden");
		this.handles.forEach((h) => h.classList.toggle("nis-hidden", !s.enableResize));
		this.toolbar.classList.toggle("nis-hidden", !s.showToolbar);
		this.position();
		if (changed) void this.refreshState();
		this.startTracking();
	}

	hide(): void {
		if (this.dragging) return;
		this.img = null;
		this.el.classList.add("nis-hidden");
		this.el.classList.remove("is-toolbar-outside");
		this.stopTracking();
	}

	// Follow the image every frame: alignment changes, re-renders, Obsidian's own resize, typing above…
	private raf = 0;
	private lastRect = "";
	private startTracking(): void {
		if (this.raf) return;
		const win = this.el.ownerDocument.defaultView ?? window;
		const tick = () => {
			this.raf = 0;
			const img = this.img;
			if (!img) return;
			if (!img.isConnected) {
				if (this.dragging) {
					this.raf = win.requestAnimationFrame(tick);
					return;
				}
				this.hide();
				this.plugin.reacquire();
				return;
			}
			const r = img.getBoundingClientRect();
			const key = `${r.left.toFixed(1)},${r.top.toFixed(1)},${r.width.toFixed(1)},${r.height.toFixed(1)}`;
			if (key !== this.lastRect) {
				this.lastRect = key;
				this.position();
			}
			this.raf = win.requestAnimationFrame(tick);
		};
		this.raf = win.requestAnimationFrame(tick);
	}
	private stopTracking(): void {
		if (this.raf) (this.el.ownerDocument.defaultView ?? window).cancelAnimationFrame(this.raf);
		this.raf = 0;
		this.lastRect = "";
	}

	/** Is the pointer over the image or any of our controls? */
	hitTest(x: number, y: number): boolean {
		if (!this.img) return false;
		const r = this.visibleRect();
		if (r && x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3) return true;
		const tb = this.toolbar.getBoundingClientRect();
		// a toolbar wider than its small image: also the corner between them, which the pointer cuts
		// through on its way
		const outside = this.el.classList.contains("is-toolbar-outside");
		const below = this.el.classList.contains("is-toolbar-below");
		const over = outside && below ? 28 : 4;
		const under = outside && !below ? 28 : 4;
		return tb.width > 0 && x >= tb.left - 4 && x <= tb.right + 4 && y >= tb.top - over && y <= tb.bottom + under;
	}

	private visibleRect(): Rect | null {
		const img = this.img;
		if (!img || !img.isConnected) return null;
		const r = img.getBoundingClientRect();
		const win = img.ownerDocument.defaultView ?? window;
		let vis = intersect(r, {
			left: 0,
			top: 0,
			right: win.innerWidth,
			bottom: win.innerHeight,
			width: win.innerWidth,
			height: win.innerHeight,
		});
		const scroller = img.closest(".cm-scroller, .markdown-preview-view, .markdown-embed-content");
		if (scroller) vis = intersect(vis, scroller.getBoundingClientRect());
		return vis;
	}

	position(): void {
		const img = this.img;
		if (!img) return;
		if (!img.isConnected) {
			if (!this.dragging) this.hide();
			return;
		}
		const r = img.getBoundingClientRect();
		const vis = this.visibleRect();
		if (!vis || vis.width < 8 || vis.height < 8) {
			this.el.classList.add("nis-hidden");
			return;
		}
		this.el.classList.remove("nis-hidden");
		const tbw = this.toolbar.offsetWidth || 260;
		const tbh = this.toolbar.offsetHeight || 30;
		this.el.setCssStyles({
			left: `${vis.left}px`,
			top: `${vis.top}px`,
			width: `${vis.width}px`,
			height: `${vis.height}px`,
		});

		const hh = Math.max(18, Math.min(48, vis.height * 0.36));
		const inset = r.width < 90 ? -11 : 7;
		const [lh, rh] = this.handles;
		const top = `${(vis.height - hh) / 2}px`;
		lh.setCssStyles({ height: `${hh}px`, top, left: `${r.left - vis.left + inset}px` });
		rh.setCssStyles({ height: `${hh}px`, top, left: `${r.right - vis.left - inset - 6}px` });

		// No room on the image: put the toolbar above it, or below it at the top of the note, and
		// keep it inside the window (small images at the right edge).
		const outside = vis.width < tbw + 16 || vis.height < Math.max(64, tbh + 16);
		const win = img.ownerDocument.defaultView ?? window;
		const scroller = img.closest(".cm-scroller, .markdown-preview-view");
		const ceiling = Math.max(0, scroller?.getBoundingClientRect().top ?? 0);
		this.el.classList.toggle("is-toolbar-outside", outside);
		this.el.classList.toggle("is-toolbar-below", outside && vis.top - tbh - 4 < ceiling);
		const shift = Math.max(4 - vis.left, Math.min(0, win.innerWidth - 4 - tbw - vis.left));
		this.toolbar.setCssStyles({ left: outside ? `${shift}px` : "" });
	}

	private async refreshState(): Promise<void> {
		const img = this.img;
		if (!img) return;
		const seq = ++this.stateSeq;
		const link = await this.plugin.resolver.read(img);
		if (seq !== this.stateSeq) return;
		this.currentAlign = link?.align ?? null;
		for (const a of ALIGNS) this.alignBtns[a].classList.toggle("is-active", a === this.currentAlign);
	}

	private async setAlign(a: Align): Promise<void> {
		const img = this.img;
		if (!img) return;
		const next = this.currentAlign === a ? null : a;
		// Wrapping needs room for text: shrink a wide image to ~45% of the line.
		let width: number | null | undefined;
		if (next === "wrap-left" || next === "wrap-right") {
			const max = this.plugin.maxWidthFor(img);
			if (img.getBoundingClientRect().width > max * 0.6) width = Math.round((max * 0.45) / 10) * 10;
		}
		const ok = await this.plugin.updateImage(img, (m) =>
			width ? { ...m, align: next, width, height: null } : { ...m, align: next },
		);
		if (ok) {
			this.currentAlign = next;
			for (const k of ALIGNS) this.alignBtns[k].classList.toggle("is-active", k === next);
			this.plugin.decorator.applyOptimistic(img, { align: next });
			window.requestAnimationFrame(() => this.position());
		}
	}

	private openMenu(e: MouseEvent): void {
		const img = this.img;
		if (!img) return;
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle(t("fitWidth"))
				.setIcon("move-horizontal")
				.onClick(() => void this.plugin.commitWidth(img, Math.floor(this.plugin.maxWidthFor(img)))),
		);
		menu.addItem((i) =>
			i
				.setTitle(t("resetSize"))
				.setIcon("rotate-ccw")
				.onClick(() => void this.plugin.commitWidth(img, null)),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle(t("edit")).setIcon("pencil").onClick(() => void this.plugin.editImage(img)));
		menu.addItem((i) => i.setTitle(t("zoom")).setIcon("maximize-2").onClick(() => this.plugin.openLightbox(img)));
		menu.addItem((i) => i.setTitle(t("copyImage")).setIcon("image").onClick(() => this.plugin.copyImage(img)));
		menu.addItem((i) => i.setTitle(t("copyLink")).setIcon("link").onClick(() => this.plugin.copyEmbed(img)));
		menu.addItem((i) => i.setTitle(t("openTab")).setIcon("external-link").onClick(() => this.plugin.openOriginal(img)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle(t("debug")).setIcon("bug").onClick(() => this.plugin.copyDebugInfo(img)));
		menu.showAtMouseEvent(e);
	}

	private startResize(e: PointerEvent, side: "left" | "right", handle: HTMLElement): void {
		const img = this.img;
		if (!img || e.button !== 0) return;
		e.preventDefault();
		e.stopPropagation();
		handle.setPointerCapture(e.pointerId);

		const s = this.plugin.settings;
		const startX = e.clientX;
		const startW = img.getBoundingClientRect().width;
		const factor = this.plugin.decorator.resizeFactor(img);
		const maxW = Math.max(s.minWidth, this.plugin.maxWidthFor(img));
		const doc = img.ownerDocument;
		const body = doc.body;
		const inlineWidth = img.style.width;
		let width = Math.round(startW);
		let moved = false;

		this.dragging = true;
		body.classList.add("nis-resizing");
		this.el.classList.add("is-dragging");
		handle.classList.add("is-active");

		const onMove = (ev: PointerEvent) => {
			const dx = ev.clientX - startX;
			if (Math.abs(dx) > 1) moved = true;
			const delta = side === "right" ? dx : -dx;
			let w = startW + factor * delta;
			const step = ev.shiftKey || ev.altKey ? 1 : Math.max(1, s.snapStep);
			w = Math.round(w / step) * step;
			w = Math.max(s.minWidth, Math.min(maxW, w));
			width = Math.round(w);
			img.classList.add("nis-dragging-img");
			img.setCssStyles({ width: `${width}px` });
			const pct = Math.round((width / maxW) * 100);
			this.badge.textContent = `${width} px · ${pct}%`;
			this.position();
		};
		const finish = (commit: boolean) => {
			handle.removeEventListener("pointermove", onMove);
			handle.removeEventListener("pointerup", onUp);
			handle.removeEventListener("pointercancel", onCancel);
			doc.removeEventListener("keydown", onKey, true);
			this.dragging = false;
			body.classList.remove("nis-resizing");
			this.el.classList.remove("is-dragging");
			handle.classList.remove("is-active");
			if (!moved) return;
			if (commit) void this.plugin.commitWidth(img, width);
			else {
				img.classList.remove("nis-dragging-img");
				img.setCssStyles({ width: inlineWidth });
				this.position();
			}
		};
		const onUp = () => finish(true);
		const onCancel = () => finish(false);
		// Esc while dragging: leave the image as it was
		const onKey = (ev: KeyboardEvent) => {
			if (ev.key !== "Escape") return;
			ev.preventDefault();
			ev.stopPropagation();
			finish(false);
		};
		handle.addEventListener("pointermove", onMove);
		handle.addEventListener("pointerup", onUp);
		handle.addEventListener("pointercancel", onCancel);
		doc.addEventListener("keydown", onKey, true);
		this.badge.textContent = `${width} px`;
	}
}
