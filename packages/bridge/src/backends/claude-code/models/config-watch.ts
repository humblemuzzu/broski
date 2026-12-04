/**
 * Watching where commands, skills, agents, output styles and settings live, so a file changed on the Mac (by hand, by
 * a terminal `claude`, by git) reaches the phone as `catalog_invalidated` (D7). The user's config dir is always
 * watched; a project's `.claude` and its `.mcp.json` from `track(cwd)`, up to `MAX_PROJECTS`, the oldest let go first.
 * The CLI's global config file (`.claude.json`, which holds the user's MCP servers) is not watched: Claude Code
 * rewrites it for its own bookkeeping (a first start, migrations, notices seen, per-project state), the catalogue's
 * probes and hosted sessions included, so a watch would drop the catalogue on the CLI's own writes. A host's
 * `initialize` and the 24 h age bring a user's MCP server's commands in. A settings file counts only once its writes
 * settled and what the catalogue sees of it changed (`settings-view.ts`): the CLI's own "always allow" writes do not.
 */

import { existsSync, type FSWatcher, watch } from "node:fs";
import { join } from "node:path";
import type { CatalogueAccess } from "../ports";
import { catalogueView } from "./settings-view";

const FOLDERS: readonly string[] = ["commands", "skills", "agents", "output-styles"];
const FILES: readonly string[] = ["settings.json", "settings.local.json"];
const PROJECT_ANCHOR = ".claude";
const PROJECT_MCP = ".mcp.json";
const MAX_PROJECTS = 16;

export interface ConfigWatchDeps {
	readonly configRoot: string;
	readonly catalogue: Pick<CatalogueAccess, "invalidate">;
	readonly debounceMs?: number;
}

export interface ConfigWatch {
	/** Starts watching the user's folders. Safe to call twice. */
	start(): void;
	/** Starts watching `<cwd>/.claude` and `<cwd>/.mcp.json`; already watched, it only becomes the newest. */
	track(cwd: string): void;
	dispose(): void;
}

/** `settings`: only a settings file changed, which counts only when what the catalogue sees of it did. */
type Changed = (settings: boolean) => void;

class Anchor {
	private readonly watchers = new Map<string, FSWatcher>();
	private readonly seen = new Map<string, string>();
	private closed = false;

	/** `project`: the root is that folder's `.claude`, whose appearing, and the folder's `.mcp.json`, are watched too. */
	constructor(
		private readonly root: string,
		private readonly changed: Changed,
		private readonly project?: string,
	) {
		for (const file of FILES) this.seen.set(file, catalogueView(join(root, file)));
		this.refresh();
	}

	/**
	 * Watches each place that exists and the folder above it for the missing ones appearing; opens what is missing. A
	 * folder's own event in the folder above is no news once it is watched: macOS also reports one for a folder made just
	 * before its watch began, and one for every change inside it, which its own watch reports.
	 */
	refresh(): void {
		if (this.project !== undefined)
			this.open(this.project, false, (name) => {
				if (name === PROJECT_MCP) this.changed(false);
				if (name === PROJECT_ANCHOR) this.appeared(this.root);
			});
		this.open(this.root, false, (name) => {
			if (name !== null && FILES.includes(name)) this.changed(true);
			if (name !== null && FOLDERS.includes(name)) this.appeared(join(this.root, name));
		});
		for (const folder of FOLDERS) this.open(join(this.root, folder), true, () => this.changed(false));
	}

	/** Whether what the catalogue sees of the settings files changed since last asked; each is seen as it is now. */
	settingsChanged(): boolean {
		let changed = false;
		for (const file of FILES) {
			const view = catalogueView(join(this.root, file));
			changed ||= this.seen.get(file) !== view;
			this.seen.set(file, view);
		}
		return changed;
	}

	/** A `.claude` holding none of the folders can only matter through its settings files (the CLI makes one so). */
	private appeared(path: string): void {
		if (this.watchers.has(path)) return;
		this.refresh();
		this.changed(path === this.root && !FOLDERS.some((folder) => existsSync(join(path, folder))));
	}

	private open(path: string, recursive: boolean, on: (name: string | null) => void): void {
		if (this.closed || this.watchers.has(path)) return;
		try {
			const watcher = watch(path, { recursive }, (_event, name) => on(name));
			watcher.on("error", () => this.drop(path));
			this.watchers.set(path, watcher);
		} catch {
			// Not there yet: `refresh` opens it once it appears.
		}
	}

	private drop(path: string): void {
		this.watchers.get(path)?.close();
		this.watchers.delete(path);
	}

	close(): void {
		this.closed = true;
		for (const watcher of this.watchers.values()) watcher.close();
		this.watchers.clear();
	}
}

type Pending = { readonly timer: ReturnType<typeof setTimeout>; readonly settings: boolean };

/**
 * A burst of changes to one place is one invalidation once it settles; a burst of settings writes alone is one only if
 * it changed what the catalogue sees.
 */
class Settling {
	private readonly pending = new Map<string, Pending>();

	constructor(
		private readonly debounceMs: number,
		private readonly invalidate: (cwd: string | undefined) => void,
	) {}

	fire(key: string, cwd: string | undefined, anchor: () => Anchor | undefined, settings: boolean): void {
		const earlier = this.pending.get(key);
		clearTimeout(earlier?.timer);
		const onlySettings = settings && (earlier?.settings ?? true);
		const timer = setTimeout(() => {
			this.pending.delete(key);
			const settingsChanged = anchor()?.settingsChanged() ?? false;
			if (settingsChanged || !onlySettings) this.invalidate(cwd);
		}, this.debounceMs);
		timer.unref?.();
		this.pending.set(key, { timer, settings: onlySettings });
	}

	clear(): void {
		for (const { timer } of this.pending.values()) clearTimeout(timer);
		this.pending.clear();
	}
}

export function createConfigWatch(deps: ConfigWatchDeps): ConfigWatch {
	const projects = new Map<string, Anchor>();
	let user: Anchor | undefined;
	const settling = new Settling(deps.debounceMs ?? 300, (cwd) => deps.catalogue.invalidate(cwd));
	const fire = settling.fire.bind(settling);

	return {
		start: () => {
			if (user === undefined)
				user = new Anchor(deps.configRoot, (settings) => fire("", undefined, () => user, settings));
			else user.refresh();
		},
		track: (cwd) => {
			const known = projects.get(cwd);
			if (known) {
				projects.delete(cwd);
				projects.set(cwd, known);
				known.refresh();
				return;
			}
			const changed: Changed = (settings) => fire(cwd, cwd, () => projects.get(cwd), settings);
			projects.set(cwd, new Anchor(join(cwd, PROJECT_ANCHOR), changed, cwd));
			for (const [oldest, anchor] of projects) {
				if (projects.size <= MAX_PROJECTS) break;
				anchor.close();
				projects.delete(oldest);
			}
		},
		dispose: () => {
			user?.close();
			user = undefined;
			for (const anchor of projects.values()) anchor.close();
			projects.clear();
			settling.clear();
		},
	};
}
