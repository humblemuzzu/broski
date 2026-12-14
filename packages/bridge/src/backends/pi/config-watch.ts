/**
 * Pi's configuration and resources in the agent dir, watched so that a `/login`, a `models.json` edit, or a template,
 * skill or extension added in a terminal reaches the phones as `catalog_invalidated` (and, for the models, a fresh
 * `status_changed`: contract README §5, catalog sink). A missed event costs a stale list until the next one: the status
 * and the catalogs re-read Pi's sources when asked (`catalog/`).
 */

import { type FSWatcher, watch } from "node:fs";
import type { BackendStatus, CatalogScope } from "../../contract";
import type { CatalogFeed } from "./catalog-feed";
import { isDirectory } from "./is-directory";
import { isFileSystemError } from "./store/open-file";

const BOTH: readonly CatalogScope[] = ["models", "commands"];

/**
 * What each entry of the agent dir changes. Pi reads its models and sign-ins from the first three, which the model list
 * and the status ask it for (`catalog/catalogs.ts`, `status.ts`); the settings and `trust.json` decide which extensions,
 * skills and templates load, and an extension may register a provider; Pi finds skills in `skills/` at any depth but
 * templates only among the direct `.md` children of `prompts/`, so a change deeper there invalidates the commands for
 * nothing (pi-coding-agent 1.10.0 `dist/core/package-manager.js:282, 324-359, 2190-2195, 2233-2244`,
 * `dist/core/trust-manager.js:180`, `docs/prompt-templates.md:55`, `docs/skills.md:59`).
 */
const SCOPES: ReadonlyMap<string, readonly CatalogScope[]> = new Map([
	["auth.json", ["models"]],
	["models.json", ["models"]],
	["models-store.json", ["models"]],
	["settings.json", BOTH],
	["trust.json", BOTH],
	["extensions", BOTH],
	["prompts", ["commands"]],
	["skills", ["commands"]],
]);
const DEBOUNCE_MS = 300;

export class ConfigWatch {
	private watcher: FSWatcher | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly changed = new Set<CatalogScope>();
	private stopped = false;

	constructor(
		private readonly agentDir: string,
		private readonly catalog: CatalogFeed,
		private readonly status: () => Promise<BackendStatus>,
	) {}

	/** Watches the agent dir when it exists and is not watched yet. */
	attach(): void {
		if (this.stopped || this.watcher !== undefined || !isDirectory(this.agentDir)) return;
		try {
			// Recursive, so a file inside `prompts/` or `skills/` is seen: on macOS one FSEvents stream, not a descriptor per file.
			const watcher = watch(this.agentDir, { persistent: false, recursive: true }, (_event, filename) => {
				const scopes = filename === null ? BOTH : scopesOf(filename);
				if (scopes !== undefined) this.schedule(scopes);
			});
			watcher.on("error", () => {
				watcher.close();
				if (this.watcher === watcher) this.watcher = undefined;
			});
			this.watcher = watcher;
		} catch (error) {
			if (!isFileSystemError(error)) throw error;
		}
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.watcher?.close();
		this.watcher = undefined;
	}

	private schedule(scopes: readonly CatalogScope[]): void {
		for (const scope of scopes) this.changed.add(scope);
		this.timer ??= setTimeout(() => {
			this.timer = undefined;
			void this.announce();
		}, DEBOUNCE_MS);
	}

	private async announce(): Promise<void> {
		if (this.stopped) return;
		const scopes = [...this.changed];
		this.changed.clear();
		for (const scope of scopes) this.catalog.emit({ type: "catalog_invalidated", scope });
		if (!scopes.includes("models")) return;
		const status = await this.status();
		if (!this.stopped) this.catalog.emit({ type: "status_changed", status });
	}
}

/**
 * What a change at `filename`, a path in the agent dir, invalidates: what its first entry holds, and nothing under a
 * hidden entry or `node_modules`, which Pi's discovery skips (`dist/core/package-manager.js:333-336, 438-441`).
 */
function scopesOf(filename: string): readonly CatalogScope[] | undefined {
	const [top = "", ...below] = filename.split("/");
	if (below.some((name) => name.startsWith(".") || name === "node_modules")) return undefined;
	return SCOPES.get(top);
}
