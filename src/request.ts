import { type RequestUrlParam, type RequestUrlResponse, requestUrl } from "obsidian";
import { t, tf } from "./i18n";

/** Why a request failed, in terms that can be told to the user. */
export type FailureKind = "timeout" | "network" | "status" | "not-image";

export class RequestError extends Error {
	constructor(
		readonly kind: FailureKind,
		readonly status = 0,
	) {
		super(kind === "timeout" ? t("reasonTimeout") : kind === "network" ? t("reasonNetwork") : kind === "status" ? tf("reasonHttp", { status }) : t("reasonNotImage"));
		this.name = "RequestError";
	}
}

export interface RequestLimits {
	/** Give up after this many ms. (Obsidian's requestUrl has no limit of its own.) */
	timeout?: number;
	/** Try again this many times after a failure that may pass. Only for requests that change nothing. */
	retries?: number;
}

/** Failures that may be gone a moment later. */
const mayPass = (status: number): boolean => status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501 && status !== 505);

const wait = (ms: number): Promise<void> => new Promise((done) => window.setTimeout(done, ms));

async function once(param: RequestUrlParam, timeout: number): Promise<RequestUrlResponse> {
	let timer = 0;
	const late = new Promise<never>((_, reject) => {
		timer = window.setTimeout(() => reject(new RequestError("timeout")), timeout);
	});
	try {
		return await Promise.race([requestUrl({ ...param, throw: false }), late]);
	} catch (err) {
		throw err instanceof RequestError ? err : new RequestError("network");
	} finally {
		window.clearTimeout(timer);
	}
}

/**
 * `requestUrl` with a time limit, new tries where they are harmless, and errors that say what
 * happened. An answer with an error status is returned, not thrown.
 */
export async function request(param: RequestUrlParam, { timeout = 30_000, retries = 0 }: RequestLimits = {}): Promise<RequestUrlResponse> {
	for (let n = 0; ; n++) {
		const last = n >= retries;
		try {
			const res = await once(param, timeout);
			if (last || !mayPass(res.status)) return res;
			// the server may say when to come back; don't make the user wait long, though
			const after = Number(header(res, "retry-after")) * 1000;
			await wait(Math.min(after > 0 ? after : 400 * 2 ** n, 4000));
		} catch (err) {
			// who has waited in vain once doesn't want to wait as long again
			if (last || (err as RequestError).kind === "timeout") throw err;
			await wait(400 * 2 ** n);
		}
	}
}

export function header(res: RequestUrlResponse, name: string): string {
	const headers = res.headers ?? {};
	const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
	return key ? headers[key] : "";
}

/** What kind of picture these bytes are, from how the file starts. "" when it isn't one that is known here. */
export function sniffMime(data: ArrayBuffer): string {
	const b = new Uint8Array(data, 0, Math.min(64, data.byteLength));
	const text = String.fromCharCode(...b);
	if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
	if (text.startsWith("\x89PNG")) return "image/png";
	if (text.startsWith("GIF8")) return "image/gif";
	if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
	if (text.startsWith("BM")) return "image/bmp";
	if (text.slice(4, 8) === "ftyp") return /avi[fs]/.test(text.slice(8, 24)) ? "image/avif" : "image/heic";
	if (/^(?:\xef\xbb\xbf)?\s*<(?:svg|\?xml)/i.test(text)) return "image/svg+xml";
	return "";
}

/** Is this a web page (say, a login form) where a picture was expected? */
const isPage = (data: ArrayBuffer): boolean => /^(?:\xef\xbb\xbf)?\s*<(?:!doctype html|html|head|body)/i.test(String.fromCharCode(...new Uint8Array(data, 0, Math.min(64, data.byteLength))));

const underWay = new Map<string, Promise<ArrayBuffer>>();

/**
 * Download a picture. Obsidian's requestUrl isn't bound by CORS, unlike reading an <img>. Asking twice
 * for the same address at the same time downloads it once.
 */
export function download(url: string): Promise<ArrayBuffer> {
	let job = underWay.get(url);
	if (!job) {
		job = (async () => {
			const res = await request({ url }, { timeout: 60_000, retries: 2 });
			if (res.status >= 400) throw new RequestError("status", res.status);
			if (!res.arrayBuffer.byteLength || isPage(res.arrayBuffer)) throw new RequestError("not-image");
			return res.arrayBuffer;
		})().finally(() => underWay.delete(url));
		underWay.set(url, job);
	}
	return job;
}
