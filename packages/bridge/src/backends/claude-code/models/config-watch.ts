/**
 * Watching where commands, skills, agents, output styles and settings live, so a file changed on the Mac (by hand, by
 * a terminal `claude`, by git) reaches the phone as `catalog_invalidated` (D7). The user's config dir is always
 * watched; a project's `.claude` and its `.mcp.json` from `track(cwd)`, up to `MAX_PROJECTS`, the oldest let go first.
 * The CLI's global config file (`.claude.json`, which holds the user's MCP servers) is not watched: Claude Code
 * rewrites it for its own bookkeeping (a first start, migrations, notices seen, per-project state), the catalogue's
 * probes and hosted sessions included, so a watch would drop the catalogue on the CLI's own writes. A host's
 * `initialize` and the 24 h age bring a user's MCP server's commands in.
 */

import { type FSWatcher, watch } from "node:fs";
import { join } from "node:path";
import type { CatalogueAccess } from "../ports";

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

class Anchor {
	private readonly watchers = new Map<string, FSWatcher>();
	private closed = false;

	/** `project`: the root is that folder's `.claude`, whose appearing, and the folder's `.mcp.json`, are watched too. */
	constructor(
		private readonly root: string,
		private readonly changed: () => void,
		private readonly project?: string,
	) {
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
				if (name === PROJECT_MCP) this.changed();
				if (name === PROJECT_ANCHOR) this.appeared(this.root);
			});
		this.open(this.root, false, (name) => {
			if (name !== null && FILES.includes(name)) this.changed();
			if (name !== null && FOLDERS.includes(name)) this.appeared(join(this.root, name));
		});
		for (const folder of FOLDERS) this.open(join(this.root, folder), true, () => this.changed());
	}

	private appeared(path: string): void {
		if (this.watchers.has(path)) return;
		this.refresh();
		this.changed();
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

export function createConfigWatch(deps: ConfigWatchDeps): ConfigWatch {
	const debounceMs = deps.debounceMs ?? 300;
	const projects = new Map<string, Anchor>();
	let user: Anchor | undefined;
	const timers = new Map<string, ReturnType<typeof setTimeout>>();

	const fire = (key: string, cwd: string | undefined): void => {
		clearTimeout(timers.get(key));
		const timer = setTimeout(() => {
			timers.delete(key);
			deps.catalogue.invalidate(cwd);
		}, debounceMs);
		timer.unref?.();
		timers.set(key, timer);
	};

	return {
		start: () => {
			if (user === undefined) user = new Anchor(deps.configRoot, () => fire("", undefined));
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
			projects.set(cwd, new Anchor(join(cwd, PROJECT_ANCHOR), () => fire(cwd, cwd), cwd));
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
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear();
		},
	};
}
