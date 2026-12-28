import { type App, Modal } from "obsidian";
import { t } from "./i18n";
import { rowGap } from "./layout";

const open = new Set<StudioModal>();

/**
 * A dialog of the plugin. It is closed when the plugin is switched off, and when the window it is in
 * goes away: Obsidian would otherwise go on sending key presses to a dialog nobody can see.
 */
export abstract class StudioModal extends Modal {
	open(): void {
		open.add(this);
		super.open();
	}

	close(): void {
		open.delete(this);
		super.close();
	}
}

/** Close the plugin's dialogs, all of them or those in one window. */
export function closeDialogs(doc?: Document): void {
	for (const modal of Array.from(open)) if (!doc || modal.containerEl.ownerDocument === doc) modal.close();
}

/** A dialog that answers once, when it closes: with `null` if it was dismissed. */
abstract class Question<T> extends StudioModal {
	protected answer: T | null = null;
	private resolve: (answer: T | null) => void = () => {};

	ask(): Promise<T | null> {
		return new Promise((resolve) => {
			this.resolve = resolve;
			this.open();
		});
	}

	protected submit(answer: T): void {
		this.answer = answer;
		this.close();
	}

	onClose(): void {
		this.contentEl.empty();
		this.resolve(this.answer);
	}

	protected buttons(): (label: string, cls: string, fn: () => void) => void {
		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		return (label, cls, fn) => row.createEl("button", { text: label, cls }).addEventListener("click", fn);
	}

	/** Enter submits; the text is selected, ready to be replaced. */
	protected ready(first: HTMLInputElement, submit: () => void, others: HTMLInputElement[] = []): void {
		for (const input of [first, ...others]) {
			input.addEventListener("keydown", (e) => {
				if (e.key !== "Enter" || e.isComposing) return;
				e.preventDefault();
				submit();
			});
		}
		window.setTimeout(() => {
			first.focus();
			first.select();
		}, 0);
	}
}

export interface SizeInfo {
	/** the picture's own size */
	natural: { w: number; h: number };
	current: { w: number; h: number };
	/** width of the text column */
	line: number;
}

/** Width / height in px, locked to the image's aspect ratio. Only the width is stored in the link. */
class SizeModal extends Question<{ width: number | null }> {
	constructor(
		app: App,
		private info: SizeInfo,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		const { natural, current, line } = this.info;
		this.titleEl.setText(t("sizeTitle"));
		this.modalEl.addClass("nis-size-modal");
		const ratio = natural.h / natural.w;

		const row = contentEl.createDiv({ cls: "nis-size-row" });
		const field = (label: string, value: number) => {
			const wrap = row.createEl("label", { cls: "nis-size-field" });
			wrap.createSpan({ text: label });
			const input = wrap.createEl("input", { type: "number", value: String(Math.round(value)), attr: { min: "1", step: "1" } });
			wrap.createSpan({ cls: "nis-size-unit", text: "px" });
			return input;
		};
		const wIn = field(t("width"), current.w);
		row.createSpan({ cls: "nis-size-lock", text: "⇄", attr: { "aria-label": t("keepRatio") } });
		const hIn = field(t("height"), current.h);
		wIn.addEventListener("input", () => {
			const w = parseFloat(wIn.value);
			if (w > 0) hIn.value = String(Math.round(w * ratio));
		});
		hIn.addEventListener("input", () => {
			const h = parseFloat(hIn.value);
			if (h > 0) wIn.value = String(Math.round(h / ratio));
		});

		contentEl.createDiv({
			cls: "nis-size-info",
			text: `${t("original")}: ${natural.w} × ${natural.h} px · ${t("lineWidth")}: ${Math.round(line)} px`,
		});

		const presets = contentEl.createDiv({ cls: "nis-size-presets" });
		const gap = rowGap(contentEl.ownerDocument);
		// n images of 1/n line width + (n-1) gaps fill the line exactly: w = p·W − (1−p)·gap
		for (const [label, p] of [["25%", 1 / 4], ["33%", 1 / 3], ["50%", 1 / 2], ["75%", 3 / 4], ["100%", 1]] as const) {
			presets.createEl("button", { text: label, attr: { "aria-label": `${label} ${t("lineWidth")}` } }).addEventListener("click", () => {
				const w = Math.floor(p * line - (1 - p) * gap);
				wIn.value = String(w);
				hIn.value = String(Math.round(w * ratio));
			});
		}

		const submit = () => {
			const width = Math.round(parseFloat(wIn.value));
			if (width > 0) this.submit({ width });
		};
		const button = this.buttons();
		button(t("resetSize"), "", () => this.submit({ width: null }));
		button(t("cancel"), "", () => this.close());
		button(t("apply"), "mod-cta", submit);
		this.ready(wIn, submit, [hIn]);
	}
}

class CaptionModal extends Question<string> {
	constructor(
		app: App,
		private initial: string,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, initial } = this;
		this.titleEl.setText(t("captionTitle"));
		this.modalEl.addClass("nis-caption-modal");
		const input = contentEl.createEl("input", { cls: "nis-caption-input", type: "text", value: initial, placeholder: t("captionPlaceholder") });
		// "|" separates the parts of an image link
		const submit = () => this.submit(input.value.replace(/\s*\|\s*/g, " / ").trim());
		const button = this.buttons();
		if (initial) button(t("remove"), "mod-warning", () => this.submit(""));
		button(t("cancel"), "", () => this.close());
		button(t("save"), "mod-cta", submit);
		this.ready(input, submit);
	}
}

/** Ask for a width. `width: null` means the picture's own size; the answer is null if the dialog was dismissed. */
export const askSize = (app: App, info: SizeInfo): Promise<{ width: number | null } | null> => new SizeModal(app, info).ask();

/** Ask for a caption. "" removes it; the answer is null if the dialog was dismissed. */
export const askCaption = (app: App, initial: string): Promise<string | null> => new CaptionModal(app, initial).ask();
