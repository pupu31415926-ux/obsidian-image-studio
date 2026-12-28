
// ── what Obsidian adds to the DOM ──────────────────────────────────────

function make(parent, tag, o = {}, fn) {
	const doc = parent.ownerDocument ?? parent;
	const el = doc.createElement(tag);
	if (typeof o === "string")
		o = { cls: o };
	if (o.cls)
		el.className = Array.isArray(o.cls) ? o.cls.join(" ") : o.cls;
	if (o.text != null)
		el.textContent = o.text;
	if (o.type)
		el.setAttribute("type", o.type);
	if (o.value != null)
		el.value = o.value;
	if (o.title)
		el.title = o.title;
	if (o.placeholder)
		el.setAttribute("placeholder", o.placeholder);
	for (const [k, v] of Object.entries(o.attr ?? {}))
		if (v != null)
			el.setAttribute(k, String(v));
	if (parent.nodeType !== 9)
		parent.appendChild(el);
	fn?.(el);
	return el;
}

/** Every window (popouts too) gets the same helpers, as in Obsidian. */
export function installDom(win) {
	const make1 = (tag) => function (o, fn) {
		return make(this, tag, o, fn);
	};
	Object.assign(win.Node.prototype, {
		createEl(tag, o, fn) {
			return make(this, tag, o, fn);
		},
		createDiv: make1("div"),
		createSpan: make1("span"),
		empty() {
			while (this.firstChild)
				this.firstChild.remove();
		},
	});
	Object.defineProperty(win.Node.prototype, "win", { configurable: true, get: function () { return (this.ownerDocument ?? this).defaultView; } });
	Object.defineProperty(win.Node.prototype, "doc", { configurable: true, get: function () { return this.ownerDocument ?? this; } });
	Object.assign(win.Element.prototype, {
		addClass(...c) { this.classList.add(...c); },
		removeClass(...c) { this.classList.remove(...c); },
		toggleClass(c, v) { for (const x of [c].flat())
			this.classList.toggle(x, v); },
		hasClass(c) { return this.classList.contains(c); },
		setText(s) { this.textContent = s; },
		setAttr(k, v) { if (v == null)
			this.removeAttribute(k);
		else
			this.setAttribute(k, String(v)); },
		setCssStyles(s) { Object.assign(this.style, s); },
		setCssProps(s) { for (const [k, v] of Object.entries(s))
			this.style.setProperty(k, v); },
	});
	win.createEl = (tag, o) => { const el = make(win.document, tag, o); return el; };
	win.createDiv = (o) => win.createEl("div", o);
	win.createSpan = (o) => win.createEl("span", o);
}

// ── events and lifecycle ───────────────────────────────────────────────

export class Events {
	constructor() {
		this.refs = [];
	}
	on(name, fn) { const r = { name, fn, src: this }; this.refs.push(r); return r; }
	off(name, fn) { this.refs = this.refs.filter((r) => r.name !== name || r.fn !== fn); }
	offref(ref) { this.refs = this.refs.filter((r) => r !== ref); }
	trigger(name, ...args) { for (const r of this.refs.slice())
		if (r.name === name)
			r.fn(...args); }
	get listeners() { return this.refs.length; }
}

export class Component {
	constructor() {
		this.undo = [];
		this.kids = [];
		this.up = false;
	}
	load() { if (this.up)
		return; this.up = true; const r = this.onload(); for (const k of this.kids)
		k.load(); return r; }
	onload() { }
	onunload() { }
	unload() {
		if (!this.up)
			return;
		this.up = false;
		while (this.kids.length)
			this.kids.pop().unload();
		while (this.undo.length)
			this.undo.pop()();
		this.onunload();
	}
	addChild(c) { this.kids.push(c); if (this.up)
		c.load(); return c; }
	removeChild(c) { this.kids = this.kids.filter((k) => k !== c); c.unload(); return c; }
	register(fn) { this.undo.push(fn); }
	registerEvent(ref) { this.register(() => ref.src.offref(ref)); }
	registerDomEvent(el, type, fn, opts) { el.addEventListener(type, fn, opts); this.register(() => el.removeEventListener(type, fn, opts)); }
	registerInterval(id) { this.register(() => clearInterval(id)); return id; }
}

export class Plugin extends Component {
	constructor(app, manifest) {
		super();
		this.app = app;
		this.manifest = manifest;
		this.commands = new Map();
		this.processors = [];
		this.tabs = [];
		this.extensions = [];
		this.stored = null;
		this.saves = 0;
	}
	addCommand(c) { this.commands.set(c.id, c); return c; }
	removeCommand(id) { this.commands.delete(id); }
	addSettingTab(t) { this.tabs.push(t); }
	addRibbonIcon() { return document.createElement("div"); }
	registerMarkdownPostProcessor(f) { this.processors.push(f); this.register(() => (this.processors = [])); return f; }
	registerEditorExtension(x) { this.extensions.push(x); this.app.__extend(x); this.register(() => this.app.__extend(null)); }
	async loadData() { return this.stored ? JSON.parse(JSON.stringify(this.stored)) : null; }
	async saveData(d) { this.saves++; this.stored = JSON.parse(JSON.stringify(d)); }
}

// ── keyboard ───────────────────────────────────────────────────────────

export class Scope {
	constructor(parent) {
		this.parent = parent;
		this.keys = [];
	}
	register(mods, key, fn) { const h = { mods, key, fn, scope: this }; this.keys.push(h); return h; }
	unregister(h) { this.keys = this.keys.filter((k) => k !== h); }
	/** true = handled */
	handle(e) {
		const down = [e.ctrlKey || e.metaKey ? "Mod" : "", e.shiftKey ? "Shift" : "", e.altKey ? "Alt" : ""].filter(Boolean).sort().join();
		for (const k of this.keys) {
			if (k.key !== null && k.key.toLowerCase() !== e.key.toLowerCase())
				continue;
			if (k.mods !== null && k.mods.slice().sort().join() !== down)
				continue;
			if (k.fn(e, { key: e.key, vkey: e.key }) === false)
				e.preventDefault();
			return true;
		}
		return this.parent ? this.parent.handle(e) : false;
	}
}
export class Keymap {
	constructor() {
		this.root = new Scope();
		this.stack = [];
	}
	pushScope(s) { this.stack.push(s); }
	popScope(s) { this.stack = this.stack.filter((x) => x !== s); }
	listen(win) {
		win.addEventListener("keydown", (e) => { if (!e.isComposing)
			(this.stack[this.stack.length - 1] ?? this.root).handle(e); }, true);
	}
}

// ── windows on top ─────────────────────────────────────────────────────

export class Modal {
	constructor(app) {
		this.app = app;
		this.scope = new Scope();
		this.shouldRestoreSelection = true;
		this.before = null;
		const doc = window.activeDocument;
		this.containerEl = make(doc, "div", "modal-container mod-dim");
		make(this.containerEl, "div", "modal-bg").addEventListener("click", () => this.close());
		this.modalEl = make(this.containerEl, "div", "modal");
		make(this.modalEl, "div", "modal-close-button").addEventListener("click", () => this.close());
		const head = make(this.modalEl, "div", "modal-header");
		this.titleEl = make(head, "div", "modal-title");
		this.contentEl = make(this.modalEl, "div", "modal-content");
		this.scope.register([], "Escape", (e) => { this.onEscapeKey(); return false; });
	}
	setTitle(t) { this.titleEl.textContent = t; return this; }
	onOpen() { }
	onClose() { }
	onEscapeKey() { this.close(); }
	open() {
		const doc = window.activeDocument;
		this.before = doc.activeElement;
		doc.body.appendChild(this.containerEl);
		this.app.keymap.pushScope(this.scope);
		Modal.shown.push(this);
		this.onOpen();
	}
	close() {
		if (!Modal.shown.includes(this))
			return;
		Modal.shown = Modal.shown.filter((m) => m !== this);
		this.app.keymap.popScope(this.scope);
		this.containerEl.remove();
		this.before?.focus?.();
		this.onClose();
	}
	static { this.shown = []; }
}

export const notices = [];
export class Notice {
	constructor(message, duration) {
		this.duration = duration;
		this.noticeEl = document.createElement("div");
		this.messageEl = this.noticeEl;
		this.entry = { text: typeof message === "string" ? message : message.textContent ?? "", hidden: false };
		notices.push(this.entry);
	}
	setMessage(m) { this.entry.text = m; return this; }
	hide() { this.entry.hidden = true; }
}

export class Menu {
	constructor() {
		this.items = [];
	}
	static { this.last = null; }
	addItem(f) {
		const i = { title: "", setTitle(x) { i.title = x; return i; }, setIcon() { return i; }, setSection() { return i; }, setWarning() { return i; }, setDisabled(v) { i.disabled = v; return i; }, setChecked() { return i; }, onClick(fn) { i.click = fn; return i; } };
		f(i);
		this.items.push(i);
		return this;
	}
	addSeparator() { return this; }
	setUseNativeMenu() { return this; }
	showAtMouseEvent() { Menu.last = this; return this; }
	showAtPosition() { Menu.last = this; return this; }
	hide() { return this; }
	onHide() { }
}

// ── files, views ───────────────────────────────────────────────────────

export class TAbstractFile {
	constructor() {
		this.path = "";
		this.name = "";
		this.parent = null;
		this.vault = null;
	}
}
export class TFile extends TAbstractFile {
	constructor() {
		super(...arguments);
		this.stat = { mtime: 1, ctime: 1, size: 0 };
		this.extension = "";
		this.basename = "";
	}
}
export class TFolder extends TAbstractFile {
	constructor() {
		super(...arguments);
		this.children = [];
	}
	isRoot() { return this.path === "/"; }
}
export class MarkdownView {
}
export class FileSystemAdapter {
}
export class App {
}
export class Editor {
}

// ── settings page ──────────────────────────────────────────────────────

export class PluginSettingTab {
	constructor(app, plugin) {
		this.app = app;
		this.plugin = plugin;
		this.containerEl = document.createElement("div");
		this.updates = 0;
	}
	display() { }
	hide() { }
	update() { this.updates++; }
	getControlValue(key) { return this.plugin.settings[key]; }
}
class Control {
	constructor(kind) {
		this.kind = kind;
		this.options = {};
		this.limits = [];
	}
	setValue(v) { this.value = v; return this; }
	getValue() { return this.value; }
	onChange(f) { this.change = f; return this; }
	setLimits(...l) { this.limits = l; return this; }
	addOption(k, t) { this.options[k] = t; return this; }
	addOptions(o) { Object.assign(this.options, o); return this; }
	setPlaceholder() { return this; }
	setDynamicTooltip() { return this; }
}
export class Setting {
	static { this.all = []; }
	constructor(containerEl) {
		this.containerEl = containerEl;
		this.name = "";
		this.desc = "";
		this.heading = false;
		this.control = null;
		Setting.all.push(this);
	}
	setName(n) { this.name = n; return this; }
	setDesc(d) { this.desc = d; return this; }
	setHeading() { this.heading = true; return this; }
	add(kind, f) { this.control = new Control(kind); f(this.control); return this; }
	addToggle(f) { return this.add("toggle", f); }
	addSlider(f) { return this.add("slider", f); }
	addDropdown(f) { return this.add("dropdown", f); }
	addText(f) { return this.add("text", f); }
	addButton(f) { return this.add("button", f); }
}

// ── functions ──────────────────────────────────────────────────────────

const icons = {};
export const addIcon = (name, svg) => { icons[name] = svg; };
export const setIcon = (el, name) => {
	const html = `<svg viewBox="0 0 100 100" data-icon="${name}">${icons[name] ?? '<rect x="22" y="22" width="56" height="56" rx="10" fill="none" stroke="currentColor" stroke-width="8"/>'}</svg>`;
	el.replaceChildren(...new DOMParser().parseFromString(html, "text/html").body.childNodes);
};
export let apiVersion = "1.14.4";
export const setApiVersion = (v) => { apiVersion = v; };
export const requireApiVersion = (v) => {
	const a = apiVersion.split(".").map(Number);
	const b = v.split(".").map(Number);
	for (let i = 0; i < 3; i++)
		if (a[i] !== b[i])
			return a[i] > b[i];
	return true;
};
export const getLanguage = () => window.__language ?? "en";
export const normalizePath = (p) => p.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "") || "/";
export const Platform = { isDesktop: true, isMobile: false, isDesktopApp: true, isMobileApp: false, isIosApp: false, isAndroidApp: false, isPhone: false, isTablet: false, isMacOS: false, isWin: false, isLinux: true, isSafari: false };
export const debounce = (f, ms) => {
	let h;
	const g = (...a) => { clearTimeout(h); h = setTimeout(() => f(...a), ms); return g; };
	g.cancel = () => clearTimeout(h);
	return g;
};
/** Requests go through fetch, so a test can answer (or not answer) them; every one is recorded. */
export const requests = [];
export async function requestUrl(r) {
	const o = typeof r === "string" ? { url: r } : r;
	requests.push({ method: o.method ?? "GET", url: o.url, body: typeof o.body === "string" ? o.body : undefined, headers: o.headers });
	const headers = { ...(o.headers ?? {}), ...(o.contentType ? { "content-type": o.contentType } : {}) };
	const res = await fetch(o.url, { method: o.method ?? "GET", headers, body: o.body });
	if (o.throw !== false && res.status >= 400)
		throw Object.assign(new Error(`Request failed, status ${res.status}`), { status: res.status });
	const data = await res.arrayBuffer();
	const text = new TextDecoder().decode(data);
	return {
		status: res.status,
		headers: Object.fromEntries(res.headers.entries()),
		arrayBuffer: data,
		text,
		get json() { return JSON.parse(text); },
	};
}
