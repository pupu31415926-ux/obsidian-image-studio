/**
 * A workspace to run the real plugin in: notes in tabs and pop-out windows, each with a real CodeMirror
 * editor that shows images like Live Preview, and a Reading view.
 */
import { Compartment, EditorState, RangeSetBuilder, StateField } from "@codemirror/state";
import * as cmState from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import * as cmView from "@codemirror/view";
import { hideObsidianOnly, imageHtml, sections, sizeOf } from "./fake-markdown.mjs";
import * as obsidian from "./fake-obsidian.mjs";
import { Events, FileSystemAdapter, Keymap, MarkdownView, Menu, Modal, TFile, TFolder, installDom, notices, requests } from "./fake-obsidian.mjs";

installDom(window);
window.activeDocument = document;
window.activeWindow = window;

/** Fill an element with rendered HTML. */
function fill(el, html) {
	el.replaceChildren(...new DOMParser().parseFromString(html, "text/html").body.childNodes);
	return el;
}

// ── Live Preview ───────────────────────────────────────────────────────

const LINK = /!\[\[([^[\]\n]+)\]\]|!\[((?:\\.|\[[^\]\n]*\]|[^\]\n])*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\)/g;
const TABLE = /^\|.*\|\n\|[-| :]+\|(?:\n\|.*\|)*/gm;
const CALLOUT = /^> \[!\w+\].*(?:\n>.*)*/gm;

/** Code and comments blanked: Live Preview shows no pictures there. */
function visible(text) {
	const blank = (m) => m.replace(/[^\n]/g, " ");
	return hideObsidianOnly(text)
		.replace(/^([ \t>]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t>]*\2[`~]*[ \t]*(?=\n|$)|$)/gm, blank)
		.replace(/(`+)(?!`)[^\n]*?[^`\n]\1(?!`)/g, blank)
		.replace(/<!--[\s\S]*?-->/g, blank)
		.replace(/\\!/g, "  ");
}

class ImageWidget extends WidgetType {
	constructor(raw, block) {
		super();
		this.raw = raw;
		this.block = block;
	}
	eq(o) { return o.raw === this.raw && o.block === this.block; }
	ignoreEvent() { return false; }
	toDOM(view) {
		const doc = view.dom.ownerDocument;
		const [, wiki, alt, url] = new RegExp(LINK.source).exec(this.raw);
		const parts = (wiki !== undefined ? wiki : `${url}|${alt}`).split(/\\?\|/);
		const holder = doc.createElement("div");
		fill(holder, imageHtml(parts[0].trim(), alt === "" ? [] : parts.slice(1), wiki !== undefined));
		const el = holder.firstElementChild;
		// since 1.12.4: div.image-embed > div.image-wrapper > img + div.image-resize-corner
		if (el.tagName === "IMG" || !this.block)
			return el;
		const box = doc.createElement("div");
		for (const a of Array.from(el.attributes))
			box.setAttribute(a.name, a.value);
		const wrap = box.appendChild(doc.createElement("div"));
		wrap.className = "image-wrapper";
		wrap.append(...Array.from(el.childNodes));
		wrap.appendChild(doc.createElement("div")).className = "image-resize-corner";
		return box;
	}
}
class RenderedWidget extends WidgetType {
	constructor(source, cls, host) {
		super();
		this.source = source;
		this.cls = cls;
		this.host = host;
	}
	eq(o) { return o.source === this.source; }
	ignoreEvent() { return false; }
	toDOM(view) {
		const el = view.dom.ownerDocument.createElement("div");
		el.className = `cm-embed-block ${this.cls} markdown-rendered`;
		if (this.cls === "cm-callout") {
			const inner = el.appendChild(el.ownerDocument.createElement("div"));
			inner.className = "callout";
			const content = inner.appendChild(el.ownerDocument.createElement("div"));
			content.className = "callout-content";
			const body = this.source.split("\n").slice(1).map((l) => l.replace(/^> ?/, "")).join("\n");
			// rendered on its own: no section info, as in Obsidian
			renderInto(content, body, this.host.file.path, this.host.app, null);
		}
		else
			fill(el, sections(this.source).map((s) => s.html).join(""));
		return el;
	}
}

function livePreview(host) {
	const build = (doc) => {
		const text = doc.toString();
		const shown = visible(text);
		const found = [];
		for (const [re, cls] of [[TABLE, "cm-table-widget"], [CALLOUT, "cm-callout"]]) {
			for (const m of shown.matchAll(re))
				found.push([m.index, m.index + m[0].length, Decoration.replace({ widget: new RenderedWidget(text.slice(m.index, m.index + m[0].length), cls, host), block: true })]);
		}
		const taken = found.slice();
		for (const m of shown.matchAll(LINK)) {
			const from = m.index;
			const to = from + m[0].length;
			if (taken.some(([a, z]) => from >= a && from < z))
				continue;
			const target = (m[1] ?? m[3]).split("|")[0];
			if (m[1] !== undefined && !/\.\w{2,5}$/.test(target.split("#")[0].trim()))
				continue; // a note: not modelled here
			const line = doc.lineAt(from);
			const block = line.from === from && line.to === to && !(m[3] !== undefined && /^https?:/.test(m[3]));
			found.push([from, to, Decoration.replace({ widget: new ImageWidget(text.slice(from, to), block), block })]);
		}
		const b = new RangeSetBuilder();
		found.sort((x, y) => x[0] - y[0]).forEach(([a, z, d]) => b.add(a, z, d));
		return b.finish();
	};
	return StateField.define({
		create: (s) => build(s.doc),
		update: (v, tr) => (tr.docChanged ? build(tr.state.doc) : v),
		provide: (f) => EditorView.decorations.from(f),
	});
}

// ── Reading view ───────────────────────────────────────────────────────

/** `full`: the note's text when sections know their lines, null when they don't. */
function renderInto(into, source, path, app, full) {
	into.textContent = "";
	for (const s of sections(source)) {
		const el = into.ownerDocument.createElement("div");
		el.className = "el-block";
		fill(el, s.html);
		const ctx = { sourcePath: path, docId: "d", frontmatter: null, addChild() { }, getSectionInfo: () => (full === null ? null : { text: full, lineStart: s.lineStart, lineEnd: s.lineEnd }) };
		for (const p of app.__plugin?.processors ?? [])
			p(el, ctx);
		into.appendChild(el);
		el.querySelectorAll(".markdown-embed").forEach((embed) => {
			const file = app.metadataCache.getFirstLinkpathDest(embed.getAttribute("src"), path);
			if (!file || file.path === path)
				return;
			fill(embed, '<div class="markdown-embed-content"><div class="markdown-preview-view markdown-rendered"><div class="markdown-preview-sizer"></div></div></div>');
			renderInto(embed.querySelector(".markdown-preview-sizer"), app.vault.disk.get(file.path), file.path, app, app.vault.disk.get(file.path));
		});
	}
}

class NoteView extends MarkdownView {
	constructor(app, file, parent, mode) {
		super();
		this.app = app;
		this.file = file;
		this.mode = "source";
		this.plugins = new Compartment();
		this.dirty = false;
		this.loading = false;
		const add = (to, cls) => { const d = to.ownerDocument.createElement("div"); d.className = cls; return to.appendChild(d); };
		this.containerEl = add(parent, "workspace-leaf-content");
		this.containerEl.dataset.type = "markdown";
		this.contentEl = add(this.containerEl, "view-content");
		const source = add(this.contentEl, "markdown-source-view cm-s-obsidian mod-cm6 is-live-preview");
		const reading = add(this.contentEl, "markdown-reading-view");
		this.sizer = add(add(reading, "markdown-preview-view markdown-rendered"), "markdown-preview-sizer");
		this.cm = new EditorView({
			parent: source,
			state: EditorState.create({
				doc: app.vault.disk.get(file.path),
				extensions: [
					EditorView.lineWrapping,
					livePreview(this),
					this.plugins.of(app.__extensions),
					EditorView.updateListener.of((u) => {
						if (!u.docChanged || this.loading)
							return;
						window.lab.docChanges++;
						this.dirty = true;
						clearTimeout(this.timer);
						this.timer = setTimeout(() => void this.save(), 400);
						app.workspace.trigger("editor-change", this.editor, this);
					}),
				],
			}),
		});
		const cm = this.cm;
		const toPos = (o) => { const l = cm.state.doc.lineAt(o); return { line: l.number - 1, ch: o - l.from }; };
		const toOff = (p) => Math.min(cm.state.doc.line(p.line + 1).to, cm.state.doc.line(p.line + 1).from + p.ch);
		this.editor = {
			cm,
			getValue: () => cm.state.doc.toString(),
			getLine: (n) => cm.state.doc.line(n + 1).text,
			lineCount: () => cm.state.doc.lines,
			getCursor: () => toPos(cm.state.selection.main.head),
			setCursor: (p) => cm.dispatch({ selection: { anchor: toOff(p) } }),
			offsetToPos: toPos,
			posToOffset: toOff,
			scrollIntoView() { },
			focus: () => cm.focus(),
			replaceRange: (s, a, z) => cm.dispatch({ changes: { from: toOff(a), to: toOff(z ?? a), insert: s } }),
			transaction: (t) => cm.dispatch({ changes: t.changes.map((c) => ({ from: toOff(c.from), to: toOff(c.to ?? c.from), insert: c.text })) }),
		};
		this.setMode(mode);
	}
	getMode() { return this.mode; }
	getViewData() { return this.cm.state.doc.toString(); }
	async save() {
		clearTimeout(this.timer);
		if (!this.dirty)
			return;
		this.dirty = false;
		await this.app.vault.write(this.file, this.getViewData(), this);
	}
	/** The file was changed elsewhere. */
	reload() {
		const text = this.app.vault.disk.get(this.file.path);
		if (text !== this.getViewData()) {
			this.loading = true;
			// only the part that differs, as Obsidian does
			const old = this.getViewData();
			let a = 0;
			while (a < old.length && a < text.length && old[a] === text[a])
				a++;
			let z = 0;
			while (z < old.length - a && z < text.length - a && old[old.length - 1 - z] === text[text.length - 1 - z])
				z++;
			this.cm.dispatch({ changes: { from: a, to: old.length - z, insert: text.slice(a, text.length - z) } });
			this.loading = false;
		}
		if (this.mode === "preview")
			this.render();
	}
	render() { renderInto(this.sizer, this.getViewData(), this.file.path, this.app, this.getViewData()); }
	setMode(mode) {
		this.mode = mode;
		this.contentEl.children[0].style.display = mode === "source" ? "" : "none";
		this.contentEl.children[1].style.display = mode === "source" ? "none" : "";
		if (mode === "preview")
			this.render();
		else
			this.sizer.textContent = "";
		this.app.workspace.trigger("layout-change");
	}
	destroy() { clearTimeout(this.timer); this.cm.destroy(); this.containerEl.remove(); }
}

// ── vault and workspace ────────────────────────────────────────────────

class Vault extends Events {
	constructor(app) {
		super();
		this.app = app;
		this.configDir = ".obsidian";
		this.files = new Map();
		this.disk = new Map();
		this.folders = new Set();
		this.log = [];
		this.adapter = Object.assign(obsidian.Platform.isMobile ? {} : new FileSystemAdapter(), {
			exists: async (p) => this.disk.has(p) || this.folders.has(p),
			mkdir: async (p) => void this.folders.add(p),
			writeBinary: async (p, d) => { this.log.push(`write ${p}`); this.disk.set(p, d); },
			readBinary: async (p) => this.disk.get(p),
			remove: async (p) => { if (!this.disk.delete(p))
				throw new Error("ENOENT"); this.log.push(`remove ${p}`); },
			rmdir: async (p) => { this.folders.delete(p); for (const k of [...this.disk.keys()])
				if (k.startsWith(p + "/"))
					this.disk.delete(k); },
			stat: async (p) => (this.disk.has(p) ? { type: "file", mtime: window.lab.mtimes?.[p] ?? Date.now(), ctime: 0, size: 1 } : null),
			list: async (p) => ({ files: [...this.disk.keys()].filter((k) => k.startsWith(p + "/")), folders: [] }),
			getFullPath: (p) => `/abs/${p}`,
			getResourcePath: (p) => `/vault/${encodeURI(p)}`,
		});
	}
	add(path, data) {
		const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "/";
		const name = path.slice(path.lastIndexOf("/") + 1);
		const dot = name.lastIndexOf(".");
		const file = Object.assign(new TFile(), { path, name, extension: dot > 0 ? name.slice(dot + 1) : "", basename: dot > 0 ? name.slice(0, dot) : name, parent: Object.assign(new TFolder(), { path: dir }), vault: this });
		this.files.set(path, file);
		this.disk.set(path, data);
		return file;
	}
	getAbstractFileByPath(p) { return this.files.get(p) ?? null; }
	getFileByPath(p) { return this.files.get(p) ?? null; }
	getFiles() { return [...this.files.values()]; }
	getResourcePath(f) { return `/vault/${f.path.split("/").map(encodeURIComponent).join("/")}`; }
	async cachedRead(f) { return this.disk.get(f.path); }
	async read(f) { return this.disk.get(f.path); }
	async readBinary(f) { return (await fetch(this.getResourcePath(f))).arrayBuffer(); }
	async createBinary(path, data) {
		if (this.disk.has(path))
			throw new Error("File already exists.");
		this.log.push(`create ${path}`);
		const f = this.add(path, data);
		this.trigger("create", f);
		return f;
	}
	async write(file, text, by = null) {
		this.disk.set(file.path, text);
		file.stat = { ...file.stat, mtime: file.stat.mtime + 1 };
		this.trigger("modify", file);
		for (const leaf of this.app.workspace.leaves) {
			const v = leaf.view;
			if (v !== by && (v.file === file || v.sizer.querySelector(".markdown-embed")))
				v.reload();
			else if (v === by && v.mode === "preview")
				v.render();
		}
	}
	async process(file, fn) {
		const open = this.app.workspace.leaves.map((l) => l.view).find((v) => v.file === file);
		if (open)
			await open.save();
		const next = fn(this.disk.get(file.path));
		if (next !== this.disk.get(file.path))
			await this.write(file, next);
		return next;
	}
	async modify(file, text) { await this.write(file, text); }
}

class Workspace extends Events {
	constructor() {
		super();
		this.leaves = [];
		this.active = null;
		this.opened = [];
		this.containerEl = document.createElement("div");
		this.containerEl.className = "workspace";
	}
	getLeavesOfType(type) { return type === "markdown" ? this.leaves : []; }
	getActiveViewOfType() { return this.active?.view ?? null; }
	get activeEditor() { return this.active?.view ?? null; }
	iterateAllLeaves(fn) { this.leaves.forEach(fn); }
	onLayoutReady(fn) { fn(); }
	getLeaf() { return this.active; }
	async openLinkText(...a) { this.opened.push(a); }
	updateOptions() { }
}

/** Obsidian resolves a link path to a file by its path or, failing that, by its name. */
function resolver(vault) {
	const cache = new Events();
	cache.getFirstLinkpathDest = (link, from) => {
		const all = vault.getFiles();
		const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/") + 1) : "";
		const p = link.split("#")[0].replace(/^\.\//, dir);
		return all.find((f) => f.path === p) ?? all.find((f) => f.path === dir + p) ?? all.find((f) => f.path === `${p}.md`) ?? all.find((f) => f.path.endsWith(`/${p}`)) ?? all.find((f) => f.name.toLowerCase() === p.toLowerCase()) ?? null;
	};
	cache.fileToLinktext = (f) => f.name;
	return cache;
}

const lab = {
	docChanges: 0,
	app: null,
	plugin: null,
	notices,
	requests,
	obsidian,
	cmView,
	cmState,
	get modal() { return Modal.shown[Modal.shown.length - 1] ?? null; },
	get menu() { return Menu.last; },
	/** Take a plugin's main.js as Obsidian does: CommonJS, with Obsidian's own modules handed in. */
	define(main) {
		const module = { exports: {} };
		const modules = { obsidian, "@codemirror/view": cmView, "@codemirror/state": cmState };
		main(module, module.exports, (id) => {
			if (!modules[id]) throw new Error(`Cannot find module ${id}`);
			return modules[id];
		});
		lab.Plugin = module.exports.default ?? module.exports;
	},
	async start(notes, opts = {}) {
		await lab.stop();
		document.body.classList.toggle("is-mobile", obsidian.Platform.isMobile);
		const app = { isMobile: obsidian.Platform.isMobile, __extensions: [], keymap: new Keymap() };
		app.keymap.listen(window);
		app.vault = new Vault(app);
		app.workspace = new Workspace();
		app.metadataCache = resolver(app.vault);
		app.fileManager = {
			getAvailablePathForAttachment: async (name) => {
				const dot = name.lastIndexOf(".");
				let path = `attachments/${name}`;
				for (let i = 1; app.vault.disk.has(path); i++)
					path = `attachments/${name.slice(0, dot)} ${i}${name.slice(dot)}`;
				return path;
			},
			generateMarkdownLink: (f) => `![[${f.name}]]`,
		};
		app.__extend = (x) => { app.__extensions = x ? [app.__extensions, x] : []; for (const l of app.workspace.leaves)
			l.view.cm.dispatch({ effects: l.view.plugins.reconfigure(app.__extensions) }); };
		document.body.appendChild(app.workspace.containerEl);
		for (const p of opts.files ?? [])
			app.vault.add(p, new ArrayBuffer(8));
		notes.forEach((n, i) => app.vault.add(n.path ?? (i ? `note${i + 1}.md` : "note.md"), n.text));
		// the plugin's own files are no part of the vault
		for (const p of opts.leftovers ?? []) {
			app.vault.folders.add(p.slice(0, p.lastIndexOf("/")));
			app.vault.disk.set(p, new ArrayBuffer(1));
		}
		lab.app = app;
		const begin = async () => {
			const plugin = new lab.Plugin(app, { id: "image-studio", name: "Image Studio", version: "test", dir: ".obsidian/plugins/image-studio" });
			plugin.stored = opts.settings ?? null;
			app.__plugin = plugin;
			lab.plugin = plugin;
			await plugin.load();
		};
		const show = () => notes.forEach((n, i) => { if (n.open !== false)
			lab.open(n.path ?? (i ? `note${i + 1}.md` : "note.md"), n.mode); });
		// notes may be on screen before the plugin is enabled, or appear later
		if (opts.before === "notes") {
			show();
			await begin();
			app.workspace.leaves.forEach((l) => l.view.mode === "preview" && l.view.render());
		}
		else {
			await begin();
			show();
		}
	},
	open(path, mode = "source") {
		const view = new NoteView(lab.app, lab.app.vault.files.get(path), lab.app.workspace.containerEl, mode);
		const leaf = { view, openFile: async (_f, s) => { lab.app.workspace.opened.push(s); }, getViewState: () => ({}) };
		lab.app.workspace.leaves.push(leaf);
		lab.app.workspace.active ??= leaf;
		return leaf;
	},
	/** Move a tab into a window of its own. */
	async popout(i) {
		const win = window.open("https://lab.test/", "_blank", "popup,width=700,height=600");
		await new Promise((done) => win.addEventListener("load", done));
		installDom(win);
		win.document.body.classList.add("mod-windows");
		const { view } = lab.app.workspace.leaves[i];
		win.document.body.appendChild(view.containerEl);
		view.cm.setRoot(win.document);
		lab.app.keymap.listen(win);
		lab.app.workspace.trigger("window-open", { win, doc: win.document }, win);
		return win;
	},
	closeWindow(win, i) {
		lab.app.workspace.trigger("window-close", { win, doc: win.document }, win);
		lab.app.workspace.leaves.splice(i, 1)[0].view.destroy();
		win.close();
		window.activeDocument = document;
	},
	focusWindow(win) { window.activeDocument = win.document; window.activeWindow = win; },
	async stop() {
		if (!lab.app)
			return;
		while (Modal.shown.length)
			Modal.shown[Modal.shown.length - 1].close();
		lab.plugin?.unload();
		for (const l of lab.app.workspace.leaves)
			l.view.destroy();
		lab.app.workspace.containerEl.remove();
		lab.app = lab.plugin = null;
		notices.length = requests.length = 0;
		Menu.last = null;
		lab.docChanges = 0;
	},
	view: (i = 0) => lab.app.workspace.leaves[i].view,
	text: (i = 0) => lab.view(i).getViewData(),
	disk: (path = "note.md") => lab.app.vault.disk.get(path),
	command(id) {
		const c = lab.plugin.commands.get(id);
		const run = (checking) => (c.editorCheckCallback ? c.editorCheckCallback(checking, lab.app.workspace.active.view.editor, lab.app.workspace.active.view) : c.checkCallback ? c.checkCallback(checking) : checking || c.callback());
		const ok = run(true) !== false;
		if (ok)
			run(false);
		return ok;
	},
	sizeOf,
};
window.lab = lab;
