/** The user's own `pi`, as the bridge found it, and what every `pi` the adapter starts runs with. */

import { homedir } from "node:os";
import { join } from "node:path";
import { expandPath } from "./pi-paths";

/** How a user installs Pi: every message that sends them to it says this. */
export const PI_INSTALL_COMMAND = "npm i -g @earendil-works/pi-coding-agent";
export const PI_INSTALL_FIX = `Install Pi (${PI_INSTALL_COMMAND}), or set "pi": {"cliPath": "/path/to/pi"} in ~/.broski/config.json`;
export const PI_UPDATE_FIX = `Update Pi: ${PI_INSTALL_COMMAND}`;

/**
 * 1.5.1 made a shutdown that stdin's end began survive the SIGTERM that follows it (pi-coding-agent 1.10.0
 * `CHANGELOG.md:409`), which the adapter's shutdown relies on (`rpc/child.ts`); the RPC features it uses are older:
 * prompt dispositions 0.99.0 (`:1038`), `agent_settled.aborted` 1.1.0 (`:774`).
 */
export const MIN_PI_VERSION = "1.5.1";

/** The Pi the adapter's facts and tests were checked against: the devDependency's version (`pi_cli.test.ts` holds them equal). */
export const CHECKED_PI_VERSION = "1.10.0";

export type PiCli =
	| { readonly found: true; readonly path: string }
	| { readonly found: false; readonly reason: string };

export interface PiInstall {
	readonly cli: PiCli;
	/** The bridge's login-shell environment, which a terminal `pi` would have. */
	readonly env: Readonly<Record<string, string>>;
	/** Where Pi keeps its configuration and sessions for that environment. */
	readonly agentDir: string;
	/** Added to the end of Pi's system prompt in every session the adapter hosts, by the bridge's extension. */
	readonly appendSystemPrompt?: string;
}

/**
 * `$PI_CODING_AGENT_DIR` with `~` expanded, else `~/.pi/agent` (pi-coding-agent 1.10.0
 * `dist/config.js:495-499, 517-531`).
 */
export function agentDirOf(env: Readonly<Record<string, string | undefined>>): string {
	const home = env.HOME || homedir();
	const configured = env.PI_CODING_AGENT_DIR;
	return (configured && expandPath(configured, home)) || join(home, ".pi", "agent");
}

/**
 * The environment of a `pi` the adapter starts: the bridge's, with Pi's automatic network activity off unless the user
 * set `PI_OFFLINE` themselves. Started with it on, Pi installs no missing npm or git package, downloads no fd or rg
 * (`managed-tools.ts`) and makes no startup request to pi.dev, such as a model catalog refresh, while it starts under a
 * phone's request (pi-coding-agent 1.10.0 `dist/core/package-manager.js:52-58`, `docs/environment-variables.md:84`);
 * a `pi` the user runs in a terminal still does all three.
 */
export function childEnv(install: PiInstall): Readonly<Record<string, string>> {
	return install.env.PI_OFFLINE === undefined ? { ...install.env, PI_OFFLINE: "1" } : install.env;
}
