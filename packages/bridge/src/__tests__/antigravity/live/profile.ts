/**
 * The isolated agy profile every live test runs in: a temp folder standing in for the user's `~/.gemini/antigravity-cli`
 * so test conversations, settings, logs, cache and presence locks never touch the user's real agy state, while `agy`
 * still authenticates through the user's own signed-in account (macOS Keychain `keyring`). `agy acp` takes the profile
 * as `--gemini-dir <root>/.gemini --app-data-dir antigravity-cli` (`agy` resolves the app data dir under the gemini dir
 * and refuses an absolute path). The terminal `agy` and `agy conversations clean` take neither flag, so they run with
 * `HOME=<root>`, whose default `~/.gemini/antigravity-cli` is the same folder.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `--app-data-dir`, agy's own default name for it. */
const APP_DATA_DIR = "antigravity-cli";

export interface AgyProfile {
	/** The home the terminal `agy` is started with. */
	readonly root: string;
	/** `--gemini-dir`: the profile's `~/.gemini`. */
	readonly geminiDir: string;
	/** Where agy in this profile keeps its settings and cache. */
	readonly appDataDir: string;
	/** Where agy in this profile holds a conversation's presence lock. */
	readonly presenceDir: string;
}

export function agyProfile(root: string): AgyProfile {
	const geminiDir = join(root, ".gemini");
	const appDataDir = join(geminiDir, APP_DATA_DIR);
	return { root, geminiDir, appDataDir, presenceDir: join(appDataDir, "presence") };
}

/** The profile's folders, made under `root`. */
export function madeProfile(root: string): AgyProfile {
	const profile = agyProfile(root);
	mkdirSync(profile.appDataDir, { recursive: true, mode: 0o700 });
	return profile;
}

/** Has the profile's terminal `agy` trust `folder`, which it would otherwise ask about before opening anything there. */
export function trustFolder(profile: AgyProfile, folder: string): void {
	writeFileSync(join(profile.appDataDir, "settings.json"), `${JSON.stringify({ trustedWorkspaces: [folder] })}\n`);
}

/**
 * Has the profile's `agy` ask before `write_file`/`edit_file` inside the workspace: agy 1.5.30 auto-allows workspace
 * writes by default while honoring `permissions.ask` in `settings.json`, so the recorder uses this to capture file
 * permission diff previews.
 */
export function askOnWrites(profile: AgyProfile): void {
	writeFileSync(
		join(profile.appDataDir, "settings.json"),
		`${JSON.stringify({ permissions: { ask: ["write_file(*)"] } })}\n`,
	);
}

/**
 * What the wire tap starts the real `agy` with when the backend asks for `args`: `agy acp` in the profile,
 * `agy conversations clean` (isolated via `HOME` in `wire-tap.ts`), and `agy --version`, which reads no profile.
 */
export function tappedArgs(args: readonly string[], profile: AgyProfile): string[] {
	if (args[0] === "acp") return [...args, "--gemini-dir", profile.geminiDir, "--app-data-dir", APP_DATA_DIR];
	if (args[0] === "conversations" && args[1] === "clean") return [...args];
	if (args.length === 1 && args[0] === "--version") return [...args];
	throw new Error(
		`the wire tap starts agy only as \`agy acp\`, \`agy conversations clean\`, or \`agy --version\`, not with ${JSON.stringify(args)}`,
	);
}

/**
 * One of agy's own logs in the profile (`<app data dir>/log/`), named as agy names them:
 * `acp-<front|worker|server>-<time>-<pid>.log` for an `agy acp` process, `cli-<time>.log` for a terminal `agy`.
 */
export interface AgyLog {
	readonly name: string;
	/**
	 * The process that wrote it: the one its first line names ("Starting language server process with pid N"), else the
	 * one its name ends with.
	 */
	readonly pid: number | undefined;
	readonly text: string;
}

const LOGGED_PID = /Starting language server process with pid (\d+)/;
const NAMED_PID = /-(\d+)\.log$/;

export function agyLogs(profile: AgyProfile): AgyLog[] {
	const dir = join(profile.appDataDir, "log");
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".log"))
		.map((name) => {
			const text = readFileSync(join(dir, name), "utf8");
			const pid = LOGGED_PID.exec(text)?.[1] ?? NAMED_PID.exec(name)?.[1];
			return { name, pid: pid === undefined ? undefined : Number(pid), text };
		});
}
