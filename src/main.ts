import { EditorView } from "@codemirror/view";
import { Component, MarkdownView, Notice, Platform, Plugin, TFile, addIcon } from "obsidian";
import { BrokenImages, hasFailed } from "./broken";
import { EDITOR_ICONS } from "./canvas/controls";
import { registerCursorCommands } from "./cursor";
import { Decorator } from "./decorator";
import { closeDialogs } from "./dialogs";
import { type Key, setLanguage, t } from "./i18n";
import { imageAt, isDecoratable, isEligible } from "./layout";
import { Lightbox } from "./lightbox";
import { LinkCheckModal } from "./link-check";
import { ImageOverlay, WRAP_ICONS } from "./overlay";
import { Pictures } from "./pictures";
import { ImageStudioSettingTab, type ImageStudioSettings, cleanSettings } from "./settings";
import { SourceResolver, rememberSection } from "./source";
import { removeLeftovers } from "./upload";
import { LooseSections, PageWatcher } from "./watcher";
import { followLinks, followRename } from "./write";

/** One window of the app: what is listened to there. */
interface Page {
	watcher: PageWatcher;
	listeners: Component;
}

/**
 * The plugin itself: what it listens to, in which windows, and who is told.
 *
 *   watcher    notices new and changed pictures       →  decorator  alignment, rows, captions
 *   source     which link belongs to a picture        →  write      changes that link safely
 *   overlay    controls on the picture under the pointer  →  pictures  what they do
 *   broken     notices for pictures that don't load
 *   lightbox, editor, link-check, settings
 */
export default class ImageStudioPlugin extends Plugin {
	settings!: ImageStudioSettings;
	resolver!: SourceResolver;
	overlay!: ImageOverlay;
	decorator!: Decorator;
	lightbox!: Lightbox;
	broken!: BrokenImages;
	pictures!: Pictures;
	private loose!: LooseSections;
	private pages = new Map<Document, Page>();
	private commandIds = new Set<string>();
	private languageApplied: string | undefined;
	private pointer: { doc: Document; x: number; y: number } | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		for (const [name, svg] of Object.entries({ ...WRAP_ICONS, ...EDITOR_ICONS })) addIcon(name, svg);
		this.resolver = new SourceResolver(this.app);
		this.lightbox = new Lightbox();
		this.overlay = new ImageOverlay(this);
		this.decorator = new Decorator(this);
		this.broken = new BrokenImages(this);
		this.pictures = new Pictures(this);
		this.loose = new LooseSections(this.handle, (doc) => this.pages.has(doc));
		this.addSettingTab(new ImageStudioSettingTab(this.app, this));

		// Remember which lines of which note rendered content comes from (Reading view, embeds, PDF).
		this.registerMarkdownPostProcessor((el, ctx) => {
			// most sections have no picture and need no attention
			if (rememberSection(el, ctx) || el.querySelector("img, .internal-embed")) this.loose.add(el);
		});
		this.registerEditorExtension([
			this.broken.extension,
			followLinks,
			// a link can change without its picture being drawn anew (undo, find and replace…)
			EditorView.updateListener.of((u) => {
				if (!u.docChanged) return;
				this.pages.get(u.view.dom.ownerDocument)?.watcher.soon(u.view, () => u.view.contentDOM.querySelectorAll("img"));
				this.broken.edited(u.view);
			}),
		]);

		const { workspace, vault } = this.app;
		this.attach(activeDocument);
		this.registerEvent(workspace.on("window-open", (_w, win) => this.attach(win.document)));
		this.registerEvent(workspace.on("window-close", (_w, win) => this.detach(win.document)));
		this.registerEvent(workspace.on("active-leaf-change", () => this.overlay.hide()));
		this.registerEvent(vault.on("modify", (file) => this.noteChanged(file.path)));
		this.registerEvent(
			vault.on("rename", (file, oldPath) => {
				if (!(file instanceof TFile)) return;
				this.resolver.invalidate(oldPath);
				this.pages.forEach((_page, doc) => this.resolver.renamed(doc, oldPath, file.path));
				followRename(oldPath, file.path);
			}),
		);
		this.addCommands();

		workspace.onLayoutReady(() => {
			// windows that were open before the plugin was
			workspace.iterateAllLeaves((leaf) => this.attach(leaf.view.containerEl.ownerDocument));
			if (Platform.isDesktopApp) void removeLeftovers(this);
		});
	}

	onunload(): void {
		closeDialogs();
		this.loose?.stop();
		this.decorator?.stop();
		this.broken?.stop();
		this.overlay?.destroy();
		this.lightbox?.close();
		this.pages.forEach((_page, doc) => {
			this.decorator?.strip(doc);
			this.broken?.strip(doc);
			doc.body.classList.remove("nis-resizing");
			doc.body.setCssProps({ "--nis-wrap-gap-x": "", "--nis-wrap-gap-y": "" });
		});
	}

	// ── pictures on the page ───────────────────────────────────────────

	/** Bring one picture in line with its link. Called for every new or changed picture. */
	private handle = (img: HTMLImageElement): void => {
		this.decorator.decorate(img);
		// also pictures that failed before we were listening (e.g. on startup)
		if (hasFailed(img)) this.broken.mark(img);
	};

	/** Change a page without the plugin being told about it. */
	quietly(doc: Document, change: () => void): void {
		const page = this.pages.get(doc);
		if (page) page.watcher.quietly(change);
		else change();
	}

	/** Pictures whose link is known only from the file (embeds that don't tell their lines). */
	private noteChanged(path: string): void {
		this.resolver.invalidate(path);
		this.pages.forEach(({ watcher }, doc) =>
			watcher.soon(`note ${path}`, () => Array.from(doc.querySelectorAll<HTMLImageElement>("[data-nis-path] img")).filter((img) => this.resolver.sourcePathOf(img) === path)),
		);
	}

	/** After a re-render the hovered <img> is replaced; pick up the new one under the pointer. */
	reacquire(): void {
		if (!this.pointer) return;
		const { doc, x, y } = this.pointer;
		const img = imageAt(doc.elementFromPoint(x, y));
		if (img) this.overlay.show(img);
	}

	// ── windows ────────────────────────────────────────────────────────

	/** Look after a window. (Every window has its own page, and its own observers and timers.) */
	private attach(doc: Document): void {
		if (this.pages.has(doc) || !doc.defaultView) return;
		const listeners = new Component();
		const watcher = new PageWatcher(doc, this.handle, () => {
			this.overlay.check();
			this.broken.pageChanged(doc);
		});
		this.pages.set(doc, { watcher, listeners });
		this.applySpacing(doc);
		this.addChild(listeners);
		this.listen(doc, doc.defaultView, listeners);
		this.addChild(watcher);
	}

	/** A window was closed: let go of it. */
	private detach(doc: Document): void {
		const page = this.pages.get(doc);
		if (!page) return;
		this.pages.delete(doc);
		closeDialogs(doc);
		this.lightbox.closeIn(doc);
		this.overlay.leave(doc);
		if (doc.defaultView) this.decorator.forget(doc.defaultView);
		if (this.pointer?.doc === doc) this.pointer = null;
		this.removeChild(page.watcher);
		this.removeChild(page.listeners);
	}

	private listen(doc: Document, win: Window, on: Component): void {
		const first = { capture: true };

		on.registerDomEvent(doc, "mouseover", (e) => {
			if (this.overlay.dragging) return;
			const img = imageAt(e.target);
			if (img) this.overlay.show(img);
		});
		on.registerDomEvent(doc, "mousemove", (e) => {
			this.pointer = { doc, x: e.clientX, y: e.clientY };
			const { overlay } = this;
			if (overlay.img && !overlay.dragging && !overlay.hitTest(e.clientX, e.clientY)) overlay.hide();
		});
		on.registerDomEvent(doc, "mouseleave", () => this.overlay.hide());
		on.registerDomEvent(doc, "scroll", () => this.overlay.moved(), { capture: true, passive: true });
		on.registerDomEvent(win, "resize", () => this.overlay.moved());

		// Touch devices have no hover: tap an image to show its controls.
		on.registerDomEvent(
			doc,
			"pointerdown",
			(e) => {
				if (e.pointerType !== "touch" && !Platform.isMobile) return;
				const target = e.target as HTMLElement;
				if (target.closest?.(".nis-ui")) return;
				if (isEligible(target)) this.overlay.show(target);
				else this.overlay.hide();
			},
			first,
		);
		on.registerDomEvent(
			doc,
			"dblclick",
			(e) => {
				if (!this.settings.dblClickZoom || !isEligible(e.target)) return;
				e.preventDefault();
				e.stopPropagation();
				void this.pictures.openLightbox(e.target);
			},
			first,
		);
		// Click a caption to edit it (like Notion).
		on.registerDomEvent(
			doc,
			"click",
			(e) => {
				const cap = (e.target as HTMLElement)?.closest?.(".nis-caption");
				const img = cap ? this.decorator.imageOfCaption(cap) : null;
				if (!isEligible(img)) return;
				e.preventDefault();
				e.stopPropagation();
				void this.pictures.editCaption(img);
			},
			first,
		);

		// Online pictures that fail to load get a notice with the address and what to do.
		on.registerDomEvent(
			doc,
			"error",
			(e) => {
				const img = e.target;
				if (isDecoratable(img) && hasFailed(img)) this.quietly(doc, () => this.handle(img));
			},
			first,
		);
		on.registerDomEvent(
			doc,
			"load",
			(e) => {
				const img = e.target as HTMLImageElement;
				if (img?.tagName !== "IMG") return;
				if (img.classList.contains("nis-broken-img")) {
					this.quietly(doc, () => {
						this.broken.unmark(img);
						this.handle(img);
					});
				}
				if (this.overlay.justLost) this.reacquire();
			},
			first,
		);
	}

	// ── commands ───────────────────────────────────────────────────────

	/** Add a command whose name follows the language setting. */
	command(command: Parameters<Plugin["addCommand"]>[0] & { name: Key }): void {
		this.commandIds.add(command.id);
		this.addCommand({ ...command, name: t(command.name) });
	}

	private addCommands(): void {
		const { workspace } = this.app;
		this.command({
			id: "view-images-in-note",
			name: "viewAll",
			checkCallback: (checking) => {
				const view = workspace.getActiveViewOfType(MarkdownView);
				if (!view) return false;
				if (!checking) {
					const pictures = this.pictures.picturesOf(view);
					if (!pictures.length) new Notice(t("noImages"));
					else this.lightbox.open(view.contentEl.ownerDocument, pictures, 0);
				}
				return true;
			},
		});
		this.command({
			id: "check-image-links",
			name: "cmdCheckLinks",
			checkCallback: (checking) => {
				const file = workspace.getActiveViewOfType(MarkdownView)?.file;
				if (!file) return false;
				if (!checking) new LinkCheckModal(this, file).open();
				return true;
			},
		});
		registerCursorCommands(this);
	}

	// ── settings ───────────────────────────────────────────────────────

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
		if (this.languageApplied !== this.settings.language) this.applyLanguage();
		this.pages.forEach(({ watcher }, doc) => {
			this.applySpacing(doc);
			if (!this.settings.showBroken) this.quietly(doc, () => this.broken.strip(doc));
			watcher.all();
		});
		this.broken.syncEditors();
	}

	/** Text-wrap spacing from settings → CSS variables on a window's <body> (styles.css uses them). */
	private applySpacing(doc: Document): void {
		doc.body.setCssProps({
			"--nis-wrap-gap-x": `${this.settings.wrapGapX}px`,
			"--nis-wrap-gap-y": `${this.settings.wrapGapY}px`,
		});
	}

	/** Switch the interface language: rebuild what carries labels all the time. */
	private applyLanguage(): void {
		this.languageApplied = this.settings.language;
		setLanguage(this.settings.language);
		this.overlay.destroy();
		this.overlay = new ImageOverlay(this);
		// (hotkeys are kept: they belong to the ids)
		this.commandIds.forEach((id) => this.removeCommand(id));
		this.addCommands();
	}
}
