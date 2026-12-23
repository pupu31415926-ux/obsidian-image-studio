import { App, MarkdownView, Modal, Notice, TFile, requestUrl } from "obsidian";
import { isPicture, isRemote, vaultFileOf } from "./edit-image";
import { t, tf } from "./i18n";
import { ImageLink, findImageLinks, serialize, writtenTarget } from "./links";
import type ImageStudioPlugin from "./main";

/**
 * A link to a GitHub *page* for an image (github.com/<owner>/<repo>/blob/<branch>/<path>). It opens
 * a web page, not the picture, so it never displays. Returns the address of the picture itself.
 */
export function githubPictureUrl(url: string): string | null {
	const m = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^?#]+)(\?[^#]*)?/i.exec(url.trim());
	if (!m) return null;
	// …/blob/…?raw=true redirects to the picture, so it works as it is
	if (m[4] && /[?&]raw=(true|1)\b/i.test(m[4])) return null;
	return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
}

export interface LinkProblem {
	link: ImageLink;
	/** 0-based line in the note */
	line: number;
	reason: string;
	/** the corrected address, when it can be fixed automatically */
	fix?: string;
}

/** Is this image link fine? Online images are asked for (HEAD first), vault images looked up. */
async function checkOne(plugin: ImageStudioPlugin, link: ImageLink, sourcePath: string): Promise<Omit<LinkProblem, "link" | "line"> | null> {
	const target = link.target;
	if (!isRemote(target)) {
		// data:, file:, app: … are not in the vault, and can't be asked for either
		if (/^[a-z][a-z0-9+.-]+:/i.test(target)) return null;
		return vaultFileOf(plugin, link, sourcePath) ? null : { reason: t("reasonMissing") };
	}
	const raw = githubPictureUrl(writtenTarget(link));
	if (raw) return { reason: t("reasonBlob"), fix: raw };
	try {
		let res = await requestUrl({ url: target, method: "HEAD", throw: false });
		// some servers do not answer HEAD: ask again the ordinary way unless the picture is really gone
		if (res.status >= 400 && res.status !== 404 && res.status !== 410) res = await requestUrl({ url: target, throw: false });
		if (res.status >= 400) return { reason: tf("reasonHttp", { status: res.status }) };
		const headers = res.headers ?? {};
		const type = (headers["content-type"] ?? headers["Content-Type"] ?? "").toLowerCase();
		if (type && !type.startsWith("image/") && !type.includes("octet-stream")) return { reason: t("reasonNotImage") };
		return null;
	} catch {
		return { reason: t("reasonNetwork") };
	}
}

/**
 * Check every image link of a note text, a few at a time. A picture used several times is asked for
 * once. `cancelled` is looked at between requests.
 */
export async function checkLinks(
	plugin: ImageStudioPlugin,
	text: string,
	sourcePath: string,
	progress: (done: number, total: number) => void,
	cancelled: () => boolean = () => false,
): Promise<{ total: number; problems: LinkProblem[] }> {
	const links = findImageLinks(text).filter((l) => isPicture(plugin, l, sourcePath));
	const lineOf = (offset: number) => text.slice(0, offset).split("\n").length - 1;
	const problems: LinkProblem[] = [];
	const asked = new Map<string, ReturnType<typeof checkOne>>();
	let done = 0;
	progress(0, links.length);
	const queue = links.slice();
	const worker = async () => {
		for (let link = queue.shift(); link && !cancelled(); link = queue.shift()) {
			const key = `${link.kind} ${writtenTarget(link)}`;
			const answer = asked.get(key) ?? checkOne(plugin, link, sourcePath);
			asked.set(key, answer);
			const p = await answer;
			if (p) problems.push({ link, line: lineOf(link.from), ...p });
			if (!cancelled()) progress(++done, links.length);
		}
	};
	await Promise.all([worker(), worker(), worker(), worker()]);
	problems.sort((a, b) => a.link.from - b.link.from);
	return { total: links.length, problems };
}

/** The open editor of a note, if any. */
export function editorOf(app: App, file: TFile): MarkdownView | null {
	let found: MarkdownView | null = null;
	app.workspace.iterateAllLeaves((leaf) => {
		if (!found && leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path && leaf.view.getMode() === "source") {
			found = leaf.view;
		}
	});
	return found;
}

/**
 * Point image links at new addresses (old URL → new URL), keeping alignment, caption and width.
 * Only image links change; an ordinary link to the same page stays. Returns how many links changed.
 */
export async function replaceImageUrls(app: App, file: TFile, map: Map<string, string>): Promise<number> {
	const edit = (text: string): { text: string; count: number; changes: Array<{ from: number; to: number; text: string }> } => {
		const changes: Array<{ from: number; to: number; text: string }> = [];
		for (const link of findImageLinks(text)) {
			const next = map.get(writtenTarget(link));
			if (next) changes.push({ from: link.from, to: link.to, text: serialize(link, link, next) });
		}
		let out = text;
		for (const c of changes.slice().reverse()) out = out.slice(0, c.from) + c.text + out.slice(c.to);
		return { text: out, count: changes.length, changes };
	};
	const view = editorOf(app, file);
	if (view) {
		const editor = view.editor;
		const { changes } = edit(editor.getValue());
		if (changes.length) {
			editor.transaction({
				changes: changes.map((c) => ({ from: editor.offsetToPos(c.from), to: editor.offsetToPos(c.to), text: c.text })),
			});
		}
		return changes.length;
	}
	let count = 0;
	await app.vault.process(file, (data) => {
		const r = edit(data);
		count = r.count;
		return r.text;
	});
	return count;
}

/** "Check image links in this note": lists links that cannot display, and fixes GitHub page links. */
export class LinkCheckModal extends Modal {
	private listEl!: HTMLDivElement;
	private statusEl!: HTMLDivElement;
	private buttons!: HTMLDivElement;
	private running = false;
	private closed = false;

	constructor(
		private plugin: ImageStudioPlugin,
		private file: TFile,
	) {
		super(plugin.app);
	}

	onOpen(): void {
		this.titleEl.setText(t("checkTitle"));
		this.modalEl.addClass("nis-check-modal");
		this.statusEl = this.contentEl.createDiv({ cls: "nis-check-status" });
		this.listEl = this.contentEl.createDiv({ cls: "nis-check-list" });
		this.buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
		void this.run();
	}

	onClose(): void {
		this.closed = true;
		this.contentEl.empty();
	}

	private async noteText(): Promise<string> {
		const view = editorOf(this.app, this.file);
		return view ? view.editor.getValue() : await this.app.vault.cachedRead(this.file);
	}

	private async run(): Promise<void> {
		if (this.running) return;
		this.running = true;
		this.listEl.empty();
		this.buttons.empty();
		const text = await this.noteText();
		const { total, problems } = await checkLinks(
			this.plugin,
			text,
			this.file.path,
			(done, all) => this.statusEl.setText(tf("checking", { done, total: all })),
			() => this.closed,
		);
		this.running = false;
		if (this.closed) return;
		this.show(total, problems);
	}

	private show(total: number, problems: LinkProblem[]): void {
		this.listEl.empty();
		this.buttons.empty();
		this.statusEl.toggleClass("is-ok", total > 0 && !problems.length);
		if (!total) this.statusEl.setText(t("checkNone"));
		else if (!problems.length) this.statusEl.setText(tf("checkAllOk", { total }));
		else this.statusEl.setText(tf("checkSummary", { total, bad: problems.length }));

		for (const p of problems) {
			const row = this.listEl.createDiv({ cls: "nis-check-row" });
			const head = row.createDiv({ cls: "nis-check-head" });
			head.createSpan({ cls: "nis-check-line", text: tf("lineNo", { n: p.line + 1 }) });
			head.createSpan({ cls: "nis-check-reason", text: p.reason });
			const url = writtenTarget(p.link);
			row.createDiv({ cls: "nis-check-url", text: url, attr: { title: url } });
			const actions = row.createDiv({ cls: "nis-check-actions" });
			if (p.fix) {
				const fix = actions.createEl("button", { cls: "mod-cta", text: t("fixRaw") });
				fix.addEventListener("click", () => void this.fix(new Map([[url, p.fix!]])));
			}
			const locate = actions.createEl("button", { text: t("locate") });
			locate.addEventListener("click", () => void this.locate(p.line));
			const copy = actions.createEl("button", { text: t("copyUrl") });
			copy.addEventListener("click", () => {
				void navigator.clipboard.writeText(url).then(() => new Notice(t("urlCopied")));
			});
		}

		const fixable = problems.filter((p) => p.fix);
		if (fixable.length > 1) {
			const all = this.buttons.createEl("button", { cls: "mod-cta", text: tf("fixAll", { n: fixable.length }) });
			all.addEventListener("click", () => void this.fix(new Map(fixable.map((p) => [writtenTarget(p.link), p.fix!]))));
		}
		const again = this.buttons.createEl("button", { text: t("recheck") });
		again.addEventListener("click", () => void this.run());
		const close = this.buttons.createEl("button", { text: t("close") });
		close.addEventListener("click", () => this.close());
	}

	private async fix(map: Map<string, string>): Promise<void> {
		const n = await replaceImageUrls(this.app, this.file, map);
		new Notice(tf("fixedN", { n }));
		await this.run();
	}

	private async locate(line: number): Promise<void> {
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(this.file, { eState: { line } });
		const view = leaf.view instanceof MarkdownView ? leaf.view : null;
		if (view?.getMode() === "source") {
			view.editor.setCursor({ line, ch: 0 });
			view.editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
		}
		this.close();
	}
}
