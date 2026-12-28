import { Component } from "obsidian";
import { IMG_SELECTOR, isDecoratable, isImageUnit, isPictureElement } from "./layout";

/** Time spent on pictures before the page gets to draw a frame (ms). */
const BUDGET = 10;
/** At most this often while text is being typed (ms). */
const PAUSE = 100;

/** Containers with any number of children: a new child says nothing about its neighbours. */
const isLong = (el: Element) => el.classList.contains("cm-content") || el.classList.contains("markdown-preview-sizer");

/**
 * Watches the page of one window and hands over exactly the pictures that a change concerns.
 *
 * - New pictures are handled in the same turn, before the browser draws them, so they never jump
 *   into place.
 * - What the plugin itself changes is not reported back to it (see `quietly`), so no change can cause
 *   the next one.
 * - Class changes are watched on the pictures only. The rest of the app may restyle itself all day
 *   without waking the plugin.
 */
export class PageWatcher extends Component {
	private win: Window & typeof globalThis;
	/** Elements added or removed, and pictures that got another address or alt text: the whole page. */
	private page: MutationObserver;
	/** Obsidian resetting the classes of a picture or its container. */
	private classes: MutationObserver;
	private watched = new WeakSet<Element>();
	private queue = new Set<HTMLImageElement>();
	private frame = 0;
	private timer = 0;
	/** Pictures are being handled right now. */
	private busy = false;
	private late = new Map<object | string, () => Iterable<HTMLImageElement>>();

	constructor(
		readonly doc: Document,
		private handle: (img: HTMLImageElement) => void,
		private after: () => void,
	) {
		super();
		this.win = (doc.defaultView ?? window);
		this.page = new this.win.MutationObserver((records) => {
			this.changed(records);
			if (this.queue.size) this.flush();
			else this.after();
		});
		this.classes = new this.win.MutationObserver((records) => {
			this.restyled(records);
			this.flush();
		});
	}

	onload(): void {
		this.page.observe(this.doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["alt", "src"] });
		this.all();
	}

	onunload(): void {
		this.page.disconnect();
		this.classes.disconnect();
		this.win.cancelAnimationFrame(this.frame);
		this.win.clearTimeout(this.timer);
		this.queue.clear();
		this.late.clear();
	}

	/** Look at every picture of the page (at the start, or when a setting changed). */
	all(): void {
		this.add(this.doc.querySelectorAll<HTMLImageElement>(IMG_SELECTOR));
		this.flush();
	}

	/** Look at some pictures again soon, once however often it is asked for with the same key. */
	soon(key: object | string, which: () => Iterable<HTMLImageElement>): void {
		this.late.set(key, which);
		if (this.timer) return;
		this.timer = this.win.setTimeout(() => {
			this.timer = 0;
			const due = Array.from(this.late.values());
			this.late.clear();
			for (const get of due) this.add(get());
			this.flush();
		}, PAUSE);
	}

	/** Change the page without being told about it. */
	quietly(change: () => void): void {
		if (this.busy) {
			change(); // asked for while handling a picture, which goes unreported anyway
			return;
		}
		// what others did before is still to be looked at
		const waiting = this.collect();
		change();
		this.page.takeRecords();
		this.classes.takeRecords();
		if (waiting) this.flush();
	}

	private add(imgs: Iterable<HTMLImageElement>): void {
		for (const img of imgs) this.queue.add(img);
	}

	/** Queue the pictures of changes that have not been reported yet. */
	private collect(): boolean {
		this.changed(this.page.takeRecords());
		this.restyled(this.classes.takeRecords());
		return this.queue.size > 0;
	}

	private changed(records: MutationRecord[]): void {
		const lines = new Set<Element>();
		for (const r of records) {
			const el = r.target as Element;
			if (r.type === "attributes") {
				if (el.tagName === "IMG") this.queue.add(el as HTMLImageElement);
				else if (el.classList.contains("internal-embed")) this.add(el.getElementsByTagName("img"));
				continue;
			}
			for (let i = 0; i < r.addedNodes.length; i++) {
				const node = r.addedNodes[i] as Element;
				if (node.nodeType !== 1) continue;
				if (node.tagName === "IMG") this.queue.add(node as HTMLImageElement);
				else if (node.firstElementChild) this.add(node.getElementsByTagName("img"));
			}
			if (!isLong(el)) lines.add(el);
		}
		// Text or pictures came into or left a line: its other pictures may sit differently in it now.
		// (Each once, however many rows a list on the page was given.)
		for (const el of lines) {
			for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
				if (isImageUnit(c)) this.add(c.tagName === "IMG" ? [c as HTMLImageElement] : c.getElementsByTagName("img"));
			}
		}
	}

	private restyled(records: MutationRecord[]): void {
		for (const { target } of records) {
			const el = target as Element;
			if (el.tagName === "IMG") this.queue.add(el as HTMLImageElement);
			else this.add(el.getElementsByTagName("img"));
		}
	}

	/** Handle what is waiting. A long list is spread over several frames. */
	private flush(): void {
		this.collect();
		const until = this.win.performance.now() + BUDGET;
		let left = false;
		this.busy = true;
		for (const img of this.queue) {
			if (this.win.performance.now() > until) {
				left = true;
				break;
			}
			this.queue.delete(img);
			if (!img.isConnected || !isDecoratable(img)) continue;
			try {
				this.handle(img);
			} catch (err) {
				console.error("Image Studio:", err); // one odd picture must not hold up the others
			}
			this.follow(img);
			const host = img.closest(".internal-embed, .nis-figure");
			if (host) this.follow(host);
		}
		this.busy = false;
		// what `handle` did to the page is no news
		this.page.takeRecords();
		this.classes.takeRecords();
		this.after();
		if (left && !this.frame) {
			this.frame = this.win.requestAnimationFrame(() => {
				this.frame = 0;
				this.flush();
			});
		}
	}

	private follow(el: Element): void {
		if (this.watched.has(el)) return;
		this.watched.add(el);
		this.classes.observe(el, { attributes: true, attributeFilter: ["class"] });
	}
}

/**
 * Looks after sections that were rendered but are not on a watched page: they are about to be put
 * there, or go somewhere else, such as a PDF.
 */
export class LooseSections {
	private observers = new Set<MutationObserver>();

	constructor(
		private handle: (img: HTMLImageElement) => void,
		private isWatched: (doc: Document) => boolean,
	) {}

	add(section: HTMLElement): void {
		const run = () => section.querySelectorAll("img").forEach((img) => isPictureElement(img) && this.handle(img));
		run();
		const observer = new MutationObserver(run);
		const stop = () => {
			observer.disconnect();
			this.observers.delete(observer);
		};
		observer.observe(section, { childList: true, subtree: true });
		this.observers.add(observer);
		// as a rule it is on the page by now, and the page's own watcher takes over
		window.setTimeout(() => {
			if (section.isConnected && this.isWatched(section.ownerDocument)) stop();
			else {
				run();
				window.setTimeout(stop, 20_000);
			}
		}, 0);
	}

	stop(): void {
		this.observers.forEach((o) => o.disconnect());
		this.observers.clear();
	}
}
