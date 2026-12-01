import { setIcon } from "obsidian";
import { t } from "./i18n";

/** Full-screen, zoomable image viewer (wheel to zoom, drag to pan, ←/→ to browse). */
export class Lightbox {
	private el: HTMLDivElement | null = null;
	private imgEl!: HTMLImageElement;
	private label!: HTMLSpanElement;
	private counter!: HTMLSpanElement;
	private captionEl!: HTMLDivElement;
	private sources: Array<{ src: string; caption: string }> = [];
	private index = 0;
	private scale = 1;
	private fitScale = 1;
	private tx = 0;
	private ty = 0;
	private nw = 0;
	private nh = 0;
	private cleanup: Array<() => void> = [];

	get isOpen(): boolean {
		return !!this.el;
	}

	open(images: HTMLImageElement[], start: number, captions: string[] = []): void {
		if (!images.length) return;
		this.close();
		this.sources = images.map((i, n) => ({ src: i.currentSrc || i.src, caption: captions[n] ?? "" }));
		this.index = Math.max(0, Math.min(start, images.length - 1));
		const doc = images[this.index].ownerDocument;
		const win = doc.defaultView ?? window;

		const el = doc.createElement("div");
		el.className = "nis-ui nis-lightbox";
		el.tabIndex = -1;

		const stage = doc.createElement("div");
		stage.className = "nis-lb-stage";
		this.imgEl = doc.createElement("img");
		this.imgEl.className = "nis-lb-img";
		this.imgEl.draggable = false;
		stage.appendChild(this.imgEl);
		el.appendChild(stage);

		this.captionEl = doc.createElement("div");
		this.captionEl.className = "nis-lb-caption";
		el.appendChild(this.captionEl);

		const bar = doc.createElement("div");
		bar.className = "nis-lb-bar";
		const btn = (icon: string, label: string, fn: () => void) => {
			const b = doc.createElement("button");
			b.className = "nis-lb-btn clickable-icon";
			b.setAttribute("aria-label", label);
			setIcon(b, icon);
			b.addEventListener("click", (e) => {
				e.stopPropagation();
				fn();
			});
			bar.appendChild(b);
			return b;
		};
		const multi = this.sources.length > 1;
		if (multi) btn("chevron-left", t("prev"), () => this.go(-1));
		btn("zoom-out", t("zoomOut"), () => this.zoomBy(1 / 1.25));
		this.label = doc.createElement("span");
		this.label.className = "nis-lb-label";
		bar.appendChild(this.label);
		btn("zoom-in", t("zoomIn"), () => this.zoomBy(1.25));
		btn("scan", t("fit"), () => this.fit());
		if (multi) {
			btn("chevron-right", t("next"), () => this.go(1));
			this.counter = doc.createElement("span");
			this.counter.className = "nis-lb-label nis-lb-counter";
			bar.appendChild(this.counter);
		}
		el.appendChild(bar);

		const closeBtn = doc.createElement("button");
		closeBtn.className = "nis-lb-close clickable-icon";
		closeBtn.setAttribute("aria-label", t("close"));
		setIcon(closeBtn, "x");
		closeBtn.addEventListener("click", () => this.close());
		el.appendChild(closeBtn);

		doc.body.appendChild(el);
		this.el = el;
		el.focus();

		// Pan / click-to-close
		let drag: { x: number; y: number; tx: number; ty: number; moved: boolean } | null = null;
		stage.addEventListener("pointerdown", (e) => {
			if (e.button !== 0) return;
			drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, moved: false };
			stage.setPointerCapture(e.pointerId);
			stage.classList.add("is-panning");
		});
		stage.addEventListener("pointermove", (e) => {
			if (!drag) return;
			const dx = e.clientX - drag.x;
			const dy = e.clientY - drag.y;
			if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
			this.tx = drag.tx + dx;
			this.ty = drag.ty + dy;
			this.apply();
		});
		stage.addEventListener("pointerup", (e) => {
			const d = drag;
			drag = null;
			stage.classList.remove("is-panning");
			if (d && !d.moved && e.target !== this.imgEl) this.close();
		});
		stage.addEventListener("dblclick", (e) => {
			const target = Math.abs(this.scale - this.fitScale) < 0.01 ? Math.max(1, this.fitScale * 2) : this.fitScale;
			this.zoomAt(target / this.scale, e.clientX, e.clientY);
		});
		stage.addEventListener(
			"wheel",
			(e) => {
				e.preventDefault();
				const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
				this.zoomAt(k, e.clientX, e.clientY);
			},
			{ passive: false },
		);

		const onKey = (e: KeyboardEvent) => {
			if (!this.el) return;
			if (e.key === "Escape") this.close();
			else if (e.key === "ArrowLeft") this.go(-1);
			else if (e.key === "ArrowRight") this.go(1);
			else if (e.key === "+" || e.key === "=") this.zoomBy(1.25);
			else if (e.key === "-") this.zoomBy(1 / 1.25);
			else if (e.key === "0") this.fit();
			else return;
			e.preventDefault();
			e.stopPropagation();
		};
		const onResize = () => this.fit();
		doc.addEventListener("keydown", onKey, true);
		win.addEventListener("resize", onResize);
		this.cleanup.push(() => doc.removeEventListener("keydown", onKey, true));
		this.cleanup.push(() => win.removeEventListener("resize", onResize));

		this.load();
	}

	close(): void {
		this.cleanup.forEach((f) => f());
		this.cleanup = [];
		this.el?.remove();
		this.el = null;
	}

	private go(delta: number): void {
		if (this.sources.length < 2) return;
		this.index = (this.index + delta + this.sources.length) % this.sources.length;
		this.load();
	}

	private load(): void {
		const { src, caption } = this.sources[this.index];
		this.imgEl.classList.add("is-loading");
		this.imgEl.onload = () => {
			this.nw = this.imgEl.naturalWidth || 1;
			this.nh = this.imgEl.naturalHeight || 1;
			this.imgEl.setCssStyles({ width: `${this.nw}px`, height: `${this.nh}px` });
			this.fit();
			this.imgEl.classList.remove("is-loading");
		};
		this.imgEl.src = src;
		this.captionEl.textContent = caption;
		this.captionEl.classList.toggle("nis-hidden", !caption);
		if (this.counter) this.counter.textContent = `${this.index + 1} / ${this.sources.length}`;
	}

	private viewport(): { w: number; h: number } {
		const r = this.el!.getBoundingClientRect();
		return { w: r.width, h: r.height };
	}

	private fit(): void {
		if (!this.el || !this.nw) return;
		const { w, h } = this.viewport();
		this.fitScale = Math.min(1, (w * 0.92) / this.nw, (h * 0.84) / this.nh);
		this.scale = this.fitScale;
		this.tx = (w - this.nw * this.scale) / 2;
		this.ty = (h - this.nh * this.scale) / 2 - h * 0.02;
		this.apply();
	}

	private zoomBy(k: number): void {
		const { w, h } = this.viewport();
		this.zoomAt(k, w / 2, h / 2);
	}

	private zoomAt(k: number, cx: number, cy: number): void {
		const next = Math.max(0.05, Math.min(20, this.scale * k));
		const real = next / this.scale;
		this.tx = cx - (cx - this.tx) * real;
		this.ty = cy - (cy - this.ty) * real;
		this.scale = next;
		this.apply();
	}

	private apply(): void {
		this.imgEl.setCssStyles({ transform: `translate(${this.tx}px, ${this.ty}px) scale(${this.scale})` });
		this.label.textContent = `${Math.round(this.scale * 100)}%`;
	}
}
