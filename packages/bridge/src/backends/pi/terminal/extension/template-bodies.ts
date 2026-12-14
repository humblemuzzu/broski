// The body of each prompt template as Pi loaded it. Pi expands a template from the text it read when it loaded its
// resources (pi-coding-agent 1.10.0 `dist/core/agent-session.js:1364-1366, 1805`, `dist/core/prompt-templates.js:102-141,
// 268-282`), not from the file, and loads them anew only with a fresh resource load, which loads this extension anew
// first: extensions, then prompts (`dist/core/resource-loader.js:434, 467`; `agent-session.js:3159-3177`,
// `dist/core/agent-session-services.js:63-69`). So a file not changed since this extension was loaded still holds what
// Pi read, and its body read then is kept for the extension's life, whatever the file says later; a file changed since,
// or one that cannot be read, gives no body, and what Pi makes of it cannot be told.
import { readFileSync, statSync } from "node:fs";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

const MAX_TEMPLATE_BYTES = 1 << 20;
/** Past this many characters of kept bodies the oldest is let go; read again, it is checked again. */
const MAX_KEPT_CHARS = 2 << 20;

export class TemplateBodies {
	private readonly loadedAt = Date.now();
	private readonly bodies = new Map<string, string>();
	private chars = 0;

	/** The template body Pi loaded from `path`; undefined when that cannot be told. */
	body(path: string): string | undefined {
		const kept = this.bodies.get(path);
		if (kept !== undefined) return kept;
		const body = this.read(path);
		if (body !== undefined) this.keep(path, body);
		return body;
	}

	private read(path: string): string | undefined {
		try {
			if (!this.unchanged(path)) return undefined;
			const body = parseFrontmatter(readFileSync(path, "utf-8")).body;
			return this.unchanged(path) ? body : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * Not changed since this extension was loaded, so before Pi read it, and small enough to read. The file's change time
	 * is the system clock's, as `loadedAt` is: only a clock set back past an edit could hide one.
	 */
	private unchanged(path: string): boolean {
		const stats = statSync(path);
		return stats.ctimeMs < this.loadedAt && stats.size <= MAX_TEMPLATE_BYTES;
	}

	private keep(path: string, body: string): void {
		this.bodies.set(path, body);
		this.chars += body.length;
		for (const [oldest, kept] of this.bodies) {
			if (this.chars <= MAX_KEPT_CHARS || this.bodies.size <= 1) break;
			this.bodies.delete(oldest);
			this.chars -= kept.length;
		}
	}
}
