/**
 * Image files a person named by path in a prompt (D11), as the CLI reads such a path: an absolute one, a `file://` URL,
 * `~/` from the `HOME` the CLI runs with, `./` and `../` from the session's folder. Live, in history and in the terminal
 * tail the same rule runs on the same `PathBase`, so a prompt shows the same attachments in all three.
 */

import { statSync } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { type FileContent, MAX_NAME_CHARS, MAX_PATH_CHARS } from "../../../contract";
import { clip } from "../bounds";
import type { PathBase } from "../ports/mapping";

const IMAGE_MIMES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".heic": "image/heic",
	".heif": "image/heif",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".tif": "image/tiff",
	".tiff": "image/tiff",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
};

const MAX_EXTRACTED = 10;
const MAX_SCAN_CHARS = 32_768;
const IMAGE_PLACEHOLDER_RE = /\[Image #\d+\]/g;
const PATH_TOKEN_RE =
	/(?:'((?:file:\/\/|\/|~\/|\.\.?\/)[^'\n]+)'|"((?:file:\/\/|\/|~\/|\.\.?\/)[^"\n]+)"|((?:file:\/\/|\/|~\/|\.\.?\/)(?:[^\s"'`<>()[\]{}\\]|\\ )+))/g;

/** Removes Claude Code's `[Image #N]` marker text when real image attachments are shown above the prompt. */
export function stripImagePlaceholders(text: string): string {
	if (!text.includes("[Image #")) return text;
	const cleaned = text
		.replace(IMAGE_PLACEHOLDER_RE, "")
		.split("\n")
		.map((line) => line.replace(/[ \t]{2,}/g, " ").trim())
		.filter((line, index, lines) => line !== "" || (index > 0 && index < lines.length - 1 && lines[index - 1] !== ""))
		.join("\n")
		.trim();
	return cleaned;
}

export function extractUserImagePaths(text: string, paths: PathBase): FileContent[] {
	if (text.length === 0 || !text.includes("/")) return [];
	const slice = text.length > MAX_SCAN_CHARS ? text.slice(0, MAX_SCAN_CHARS) : text;
	const files: FileContent[] = [];
	const seen = new Set<string>();
	for (const match of slice.matchAll(PATH_TOKEN_RE)) {
		if (files.length >= MAX_EXTRACTED) break;
		const raw = match[1] ?? match[2] ?? match[3];
		if (!raw) continue;
		const unescaped = match[3] !== undefined ? raw.replace(/\\ /g, " ") : raw;
		const candidate = cleanPath(unescaped);
		const mimeType = IMAGE_MIMES[extname(candidate).toLowerCase()];
		if (mimeType === undefined) continue;
		const resolved = resolveLocalPath(candidate, paths);
		if (resolved === undefined || resolved.length > MAX_PATH_CHARS || seen.has(resolved)) continue;
		if (!isExistingFile(resolved)) continue;
		seen.add(resolved);
		const name = basename(resolved);
		files.push({
			kind: "file",
			uri: resolved,
			mimeType,
			...(name !== "" && { name: clip(name, MAX_NAME_CHARS) }),
		});
	}
	return files;
}

function cleanPath(raw: string): string {
	let path = raw.trim();
	if (path.toLowerCase().startsWith("file://")) {
		try {
			path = decodeURIComponent(path.slice("file://".length));
		} catch {
			path = path.slice("file://".length);
		}
	}
	return path.replace(/[.,;:!?]+$/, "");
}

function resolveLocalPath(path: string, { cwd, home }: PathBase): string | undefined {
	if (path.startsWith("~/")) return home ? resolve(home, path.slice(2)) : undefined;
	if (isAbsolute(path)) return resolve(path);
	if (cwd && (path.startsWith("./") || path.startsWith("../"))) return resolve(cwd, path);
	return undefined;
}

function isExistingFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}
