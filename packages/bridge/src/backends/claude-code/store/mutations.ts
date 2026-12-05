/** Rename (`renameSession`), fork (`forkSession`) and delete (the OS trash) of a session nobody hosts (D27). */

import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ACCEPTED, isRejected, rejected } from "../../../adapter-kit/rejections";
import {
	type ActionResult,
	type ForkPoint,
	MAX_NAME_CHARS,
	type NewSessionResult,
	type Rejected,
	type SessionId,
} from "../../../contract";
import { clip } from "../bounds";
import { parseChildRef } from "../ids";
import type { LiveOverlay } from "../ports/store";
import { moveToTrash, servicesTrash } from "../trash";
import { finishedEnd, positionOfItem } from "./chain-lookup";
import { openChain } from "./chain-reader";
import { sourceOf } from "./chain-sources";
import type { StoreContext } from "./context";
import { announceSession } from "./get";
import { attempt, attemptDone } from "./guard";
import { locateSession } from "./info";

const CHILD_REFUSAL = "a subagent's session cannot be renamed, forked or deleted: it belongs to its parent";

export async function renameStored(
	ctx: StoreContext,
	sessionId: SessionId,
	title: string,
	live: LiveOverlay,
): Promise<ActionResult> {
	if (parseChildRef(sessionId) !== undefined) return rejected("unsupported", CHILD_REFUSAL);
	const text = clip(title.trim(), MAX_NAME_CHARS);
	if (text === "") return rejected("invalid_input", "a title cannot be empty");
	const located = await locateSession(ctx, sessionId);
	if (isRejected(located)) return located;
	const failed = await attemptDone(() => ctx.deps.services.sdk.renameSession(sessionId, text));
	if (failed !== undefined) return failed;
	ctx.index.drop(sessionId);
	await announceSession(ctx, sessionId, live);
	return ACCEPTED;
}

export async function forkStored(
	ctx: StoreContext,
	sessionId: SessionId,
	at: ForkPoint | undefined,
	live: LiveOverlay,
): Promise<NewSessionResult> {
	if (parseChildRef(sessionId) !== undefined) return rejected("unsupported", CHILD_REFUSAL);
	const located = await locateSession(ctx, sessionId);
	if (isRejected(located)) return located;
	const upTo = await forkEnd(ctx, sessionId, at, live);
	if (isRejected(upTo)) return upTo;
	const options = upTo.uuid === undefined ? undefined : { upToMessageId: upTo.uuid };
	const forked = await attempt(() => ctx.deps.services.sdk.forkSession(sessionId, options));
	if (isRejected(forked)) return forked;
	await ctx.deps.ownership.claim(forked.sessionId);
	await ctx.forks.link(forked.sessionId, sessionId);
	await announceSession(ctx, forked.sessionId, live);
	return {
		status: "accepted",
		session: { backend: "claude-code", sessionId: forked.sessionId },
	};
}

/** The last entry a fork keeps; undefined keeps the whole chain. */
async function forkEnd(
	ctx: StoreContext,
	sessionId: SessionId,
	at: ForkPoint | undefined,
	live: LiveOverlay,
): Promise<{ uuid: string | undefined } | Rejected> {
	const cut = live.row(sessionId)?.cut;
	if (at === undefined) {
		if (cut === undefined) return { uuid: undefined };
		return cut.lastUuidBefore === null
			? rejected("invalid_input", "the session has nothing finished to fork yet")
			: { uuid: cut.lastUuidBefore };
	}
	const opened = await sourceOf(ctx, sessionId);
	if (isRejected(opened)) return opened;
	const snapshot = await openChain(ctx, opened.source);
	if (isRejected(snapshot)) return snapshot;
	const { index } = snapshot;
	const found = positionOfItem(index, at.itemId);
	if (found === undefined) return rejected("not_found", `no transcript item ${at.itemId}`);
	const answered = at.position === "through" ? index.toolResults.get(at.itemId) : undefined;
	const position = at.position === "through" ? (answered ?? found) : found - 1;
	const uuid = index.uuids[position];
	if (uuid === undefined) return rejected("invalid_input", "nothing comes before the first item");
	const limit = finishedEnd(index, cut?.lastUuidBefore);
	return position < limit ? { uuid } : rejected("invalid_input", "the item belongs to the run in progress");
}

/**
 * The transcript goes to the Trash, then the session's directory (subagents, sidecars). Once the transcript is gone the
 * session is too, so a directory that stays behind is reported, not undone.
 */
export async function removeStored(ctx: StoreContext, sessionId: SessionId): Promise<ActionResult> {
	if (parseChildRef(sessionId) !== undefined) return rejected("unsupported", CHILD_REFUSAL);
	const located = await locateSession(ctx, sessionId);
	if (isRejected(located)) return located;
	const directory = join(dirname(located.path), sessionId);
	const target = servicesTrash(ctx.deps.services);
	const moved = await moveToTrash([located.path], target);
	if (isRejected(moved)) return moved;
	const leftOver = (await isDirectory(directory)) ? await moveToTrash([directory], target) : ACCEPTED;
	ctx.index.drop(sessionId);
	ctx.locator.forget(sessionId);
	ctx.deps.catalog.emit({
		type: "session_removed",
		session: { backend: "claude-code", sessionId },
	});
	if (!isRejected(leftOver)) return ACCEPTED;
	const why = leftOver.rejection.message;
	return rejected("backend_error", `the session went to the Trash, but its folder ${directory} stayed: ${why}`);
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}
