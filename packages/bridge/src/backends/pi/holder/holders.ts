/** Pi's holders under `~/.broski/pi-hosts` (`adapter-kit/holder/holders.ts`), and `holder.json` as Pi's holder writes it. */

import { homedir } from "node:os";
import { join } from "node:path";
import { holderPids as holderPidsUnder, metaRecord } from "../../../adapter-kit/holder/holders";
import { HOLDER_VERSION, type HolderMeta } from "./protocol";

/** `~/.broski/pi-hosts`. */
export function defaultHoldersRoot(): string {
	return join(homedir(), ".broski", "pi-hosts");
}

/** `holder.json` of a holder this bridge can talk to; undefined when it is unreadable or another version's. */
export function readMeta(dir: string): HolderMeta | undefined {
	const value = metaRecord(dir);
	if (value === undefined || value.holderVersion !== HOLDER_VERSION) return undefined;
	const { pid, piPid, agentStart, sessionId, file, cwd, startedAt, extension } = value;
	if (typeof sessionId !== "string" || typeof file !== "string" || typeof cwd !== "string") return undefined;
	if (typeof pid !== "number" || typeof startedAt !== "number" || typeof extension !== "string") return undefined;
	return {
		holderVersion: HOLDER_VERSION,
		pid,
		...(typeof piPid === "number" && { piPid }),
		...(typeof agentStart === "string" && { agentStart }),
		sessionId,
		file,
		cwd,
		startedAt,
		extension,
	};
}

/** What Pi's holders and their `pi` are, for a sweep to spare (`holderPids` of the kit). */
export function holderPids(root: string): ReadonlySet<number> {
	return holderPidsUnder(root, "piPid");
}
