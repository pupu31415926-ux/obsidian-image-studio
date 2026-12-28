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
			if (this.img) void this.plugin.pictures.editCaption(this.img);
		});
		btn("pencil", t("edit"), () => {
			if (this.img) void this.plugin.pictures.editImage(this.img);
		});
		btn("ruler", t("size"), () => {
			if (this.img) void this.plugin.pictures.editSize(this.img);
		});
		btn("more-horizontal", t("more"), (e) => this.openMenu(e));
		this.el.appendChild(this.toolbar);

		this.badge = doc.createElement("div");
		this.badge.className = "nis-badge";
		this.el.appendChild(this.badge);

		doc.body.appendChild(this.el);
	}

	destroy(): void {
		this.unfollow();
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
			this.unfollow();
			img.ownerDocument.body.appendChild(this.el);
		}
		const changed = this.img !== img;
		this.img = img;
		this.el.classList.remove("nis-hidden");
		this.handles.forEach((h) => h.classList.toggle("nis-hidden", !s.enableResize));
		this.toolbar.classList.toggle("nis-hidden", !s.showToolbar);
		this.position();
		if (changed) {
			void this.refreshState();
			this.follow(img);
		}
	}

	hide(): void {
		if (this.dragging) return;
		this.img = null;
		this.el.classList.add("nis-hidden");
		this.el.classList.remove("is-toolbar-outside");
		this.unfollow();
	}

	/** Watches what can move the image. Nothing runs while the page stands still. */
	private sizes: ResizeObserver | null = null;
	private frame: { win: Window; id: number } | null = null;

	/** Stay on the image when it moves: its own size, text above it, the pane, scrolling (see main). */
	private follow(img: HTMLImageElement): void {
		this.unfollow();
		const win = img.ownerDocument.defaultView;
		if (!win) return;
		this.sizes = new win.ResizeObserver(() => this.moved());
		this.sizes.observe(img);
		for (const sel of [".cm-content, .markdown-preview-sizer", ".cm-scroller, .markdown-preview-view", ".workspace-leaf-content"]) {
			const el = img.closest(sel);
			if (el) this.sizes.observe(el);
		}
	}

	private unfollow(): void {
		this.sizes?.disconnect();
		this.sizes = null;
		this.frame?.win.cancelAnimationFrame(this.frame.id);
		this.frame = null;
	}

	/** The image may be somewhere else now: look once before the next frame is drawn. */
	moved(): void {
		if (!this.img || this.frame) return;
		const win = this.img.ownerDocument.defaultView;
		if (!win) return;
		const id = win.requestAnimationFrame(() => {
			this.frame = null;
			this.position();
		});
		this.frame = { win, id };
	}

	/** After a change of the page: the image may have been replaced by a new one. */
	check(): void {
		if (!this.img) return;
		if (this.img.isConnected) this.moved();
		else if (!this.dragging) {
			this.hide();
			this.lostAt = Date.now();
			this.plugin.reacquire();
		}
	}
	/** When the image went away under the pointer; its replacement may still be loading. */
	private lostAt = 0;
	get justLost(): boolean {
		return !this.img && Date.now() - this.lostAt < 2000;
	}

	/** A window is going away: don't stay in it. */
	leave(doc: Document): void {
		if (this.el.ownerDocument !== doc) return;
		this.dragging = false;
		this.hide();
		this.el.remove();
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
			const max = this.plugin.pictures.maxWidthFor(img);
			if (img.getBoundingClientRect().width > max * 0.6) width = Math.round((max * 0.45) / 10) * 10;
		}
		const ok = await this.plugin.pictures.updateImage(img, (m) =>
			width ? { ...m, align: next, width, height: null } : { ...m, align: next },
		);
		if (!ok) return;
		this.currentAlign = next;
		for (const k of ALIGNS) this.alignBtns[k].classList.toggle("is-active", k === next);
		this.plugin.decorator.applyOptimistic(img, { align: next });
		this.moved();
	}

	private openMenu(e: MouseEvent): void {
		const img = this.img;
		if (!img) return;
		const menu = new Menu();
		menu.addItem((i) =>
			i
				.setTitle(t("fitWidth"))
				.setIcon("move-horizontal")
				.onClick(() => void this.plugin.pictures.commitWidth(img, Math.floor(this.plugin.pictures.maxWidthFor(img)))),
		);
		menu.addItem((i) =>
			i
				.setTitle(t("resetSize"))
				.setIcon("rotate-ccw")
				.onClick(() => void this.plugin.pictures.commitWidth(img, null)),
		);
		menu.addSeparator();
		menu.addItem((i) => i.setTitle(t("edit")).setIcon("pencil").onClick(() => void this.plugin.pictures.editImage(img)));
		menu.addItem((i) => i.setTitle(t("zoom")).setIcon("maximize-2").onClick(() => void this.plugin.pictures.openLightbox(img)));
		menu.addItem((i) => i.setTitle(t("copyImage")).setIcon("image").onClick(() => void this.plugin.pictures.copyImage(img)));
		menu.addItem((i) => i.setTitle(t("copyLink")).setIcon("link").onClick(() => void this.plugin.pictures.copyEmbed(img)));
		menu.addItem((i) => i.setTitle(t("openTab")).setIcon("external-link").onClick(() => void this.plugin.pictures.openOriginal(img)));
		menu.addSeparator();
		menu.addItem((i) => i.setTitle(t("debug")).setIcon("bug").onClick(() => void this.plugin.pictures.copyDebugInfo(img)));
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
		const maxW = Math.max(s.minWidth, this.plugin.pictures.maxWidthFor(img));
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
			if (commit) void this.plugin.pictures.commitWidth(img, width);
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
