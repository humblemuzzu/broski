/** Claude Code's holders (`adapter-kit/holder/holders.ts`) under `~/.broski/cc-hosts`, and their `holder.json`. */

import { homedir } from "node:os";
import { join } from "node:path";
import { holderPids as holderPidsUnder, metaRecord } from "../../../adapter-kit/holder/holders";
import { HolderMeta } from "./records";

/** `~/.broski/cc-hosts`. */
export function defaultHoldersRoot(): string {
	return join(homedir(), ".broski", "cc-hosts");
}

/** `holder.json` of a holder this bridge can talk to; undefined when it is unreadable or another version's. */
export function readMeta(dir: string): HolderMeta | undefined {
	const parsed = HolderMeta.safeParse(metaRecord(dir));
	return parsed.success ? parsed.data : undefined;
}

/** What Claude Code's holders and their `claude` are, for a sweep to spare (`holderPids` of the kit). */
export function holderPids(root: string): ReadonlySet<number> {
	return holderPidsUnder(root, "cliPid");
}
