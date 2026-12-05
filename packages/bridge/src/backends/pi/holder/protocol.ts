/**
 * Pi's holder on the kit's protocol (`adapter-kit/holder/protocol.ts`): its version, its subcommand, the launch spec a
 * bridge hands it and the `holder.json` it writes. Pi's records start with `type`, so the holder's own frames never
 * collide with them.
 */

import { isRecord } from "../../../adapter-kit/holder/protocol";

export const HOLDER_VERSION = 1;

/** The argument a bridge binary is started with to be a holder; the holder's directory follows it. */
export const HOLDER_SUBCOMMAND = "__pi-holder";

/** What the bridge writes once on the holder's stdin: the environment holds secrets, so never argv nor a file. */
export interface HolderSpec {
	readonly version: number;
	readonly sessionId: string;
	readonly file: string;
	readonly cwd: string;
	readonly cliPath: string;
	readonly args: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	/** The bridge extension's hash, which tells a later bridge whether this `pi` runs its own extension. */
	readonly extension: string;
}

/** `holder.json`, for a later bridge to find the holder by; it signals `piPid` only while `agentStart` matches. */
export interface HolderMeta {
	readonly holderVersion: number;
	readonly pid: number;
	readonly piPid?: number;
	/** How `ps` read the start of `pi`, which tells it from a later process given its pid. */
	readonly agentStart?: string;
	readonly sessionId: string;
	readonly file: string;
	readonly cwd: string;
	readonly startedAt: number;
	readonly extension: string;
}

export function parseSpec(text: string): HolderSpec | undefined {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(value)) return undefined;
	const { version, sessionId, file, cwd, cliPath, args, env, extension } = value;
	if (version !== HOLDER_VERSION || !isStringList(args) || !isStringMap(env)) return undefined;
	if (typeof sessionId !== "string" || typeof file !== "string" || typeof cwd !== "string") return undefined;
	if (typeof cliPath !== "string" || typeof extension !== "string") return undefined;
	return { version, sessionId, file, cwd, cliPath, args, env, extension };
}

function isStringList(value: unknown): value is readonly string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringMap(value: unknown): value is Readonly<Record<string, string>> {
	return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}
