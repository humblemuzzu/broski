/**
 * Pi's find and grep tools run fd and rg: `<agentDir>/bin/<name>` first, else the first of its names on PATH, else Pi
 * downloads it, which it never does offline (pi-coding-agent 1.10.0 `dist/utils/tools-manager.js:13-18, 63-80,
 * 289-299`; `dist/core/tools/find.js:124`, `grep.js:61`). A `pi` in a terminal downloads both as it starts
 * (`dist/modes/interactive/interactive-mode.js:886-887`); a `pi` the bridge hosts runs offline (`childEnv`).
 */

import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { childEnv, type PiInstall } from "./pi-install";

const MANAGED = [
	{ tool: "find", binary: "fd", names: ["fd", "fdfind"] },
	{ tool: "grep", binary: "rg", names: ["rg"] },
] as const;

/** Pi's own reading of `PI_OFFLINE` (`tools-manager.js:13-18`). */
function isOffline(value: string | undefined): boolean {
	if (!value) return false;
	const lower = value.toLowerCase();
	return value === "1" || lower === "true" || lower === "yes";
}

function isProgram(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Why a hosted `pi` could not run its find or grep tool, when it could not. */
export function managedToolsProblem(install: PiInstall): string | undefined {
	const env = childEnv(install);
	if (!isOffline(env.PI_OFFLINE)) return undefined;
	const bin = join(install.agentDir, "bin");
	// A relative entry would be resolved in a session's directory, which no status has.
	const path = (env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));
	const missing = MANAGED.filter(
		({ binary, names }) =>
			!existsSync(join(bin, binary)) && !names.some((name) => path.some((dir) => isProgram(join(dir, name)))),
	);
	if (missing.length === 0) return undefined;
	const tools = missing.map((each) => each.tool).join(" and ");
	const binaries = missing.map((each) => each.binary).join(" and ");
	const them = missing.length > 1 ? "them" : "it";
	return (
		`Sessions the phone runs cannot use Pi's ${tools} tool${missing.length > 1 ? "s" : ""}: ${binaries} ` +
		`${missing.length > 1 ? "are" : "is"} neither in ${bin} nor on the PATH, and the bridge runs Pi offline, so Pi ` +
		`does not download ${them}. Run \`pi\` once in a terminal so it can download ${them}, or install ${them}.`
	);
}
