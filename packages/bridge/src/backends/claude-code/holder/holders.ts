/**
 * Claude Code's holders (`adapter-kit/holder/holders.ts`). A holder's directory is named after the session its CLI
 * started on, and `/clear` moves the CLI to another one, so a session's holder is found by what each `holder.json` says
 * the CLI holds now.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { holderDirs, holderPids as holderPidsUnder, metaRecord } from "../../../adapter-kit/holder/holders";
import { HolderMeta } from "./records";

export { holderDirs, removeStale, stopHolders } from "../../../adapter-kit/holder/holders";

/** `~/.broski/cc-hosts`. */
export function defaultHoldersRoot(): string {
	return join(homedir(), ".broski", "cc-hosts");
}

/** `holder.json` of a holder this bridge can talk to; undefined when it is unreadable or another version's. */
export function readMeta(dir: string): HolderMeta | undefined {
	const parsed = HolderMeta.safeParse(metaRecord(dir));
	return parsed.success ? parsed.data : undefined;
}

/** The directory of the holder whose CLI holds `sessionId`, if any. */
export function holderOf(root: string, sessionId: string): string | undefined {
	return holderDirs(root).find((dir) => readMeta(dir)?.sessionId === sessionId);
}

/** What Claude Code's holders and their `claude` are, for a sweep to spare (`holderPids` of the kit). */
export function holderPids(root: string): ReadonlySet<number> {
	return holderPidsUnder(root, "cliPid");
}
