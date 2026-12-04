/**
 * `session/new` and `session/load` on the live front, as a host begins: with the session's MCP lease and phone note,
 * read for the sign-in they show (`catalog/catalogs.ts`). A session agy opens after its request's deadline has passed
 * has no host: agy is told to close it, so no worker goes on running for nobody, and a new one's empty conversation is
 * deleted as a probe's is.
 */

import { isRejected } from "../../../adapter-kit/rejections";
import type { Rejected } from "../../../contract";
import { NewSessionResult } from "../acp/frames";
import { REQUEST_DEADLINE_MS } from "../acp/rpc";
import type { AgyProcess } from "../agy-process";
import type { AgyCatalogs } from "../catalog/catalogs";
import type { AgyInstall } from "../install";
import type { AgyFront } from "./front";
import { type Loaded, loadSession } from "./load";
import { type AgyMcpLease, callOnFront, closeIfOffered, refusalOf, sessionOpenParams } from "./session-params";

export interface FrontOpener {
	readonly front: AgyFront;
	/** The front hosts no session, so it may be started again. */
	readonly idle: () => boolean;
	readonly install: AgyInstall;
	readonly catalogs: AgyCatalogs;
	/** Deletes the conversation agy made on disk for a session nobody prompted. */
	readonly cleanup?: (sessionId: string) => unknown;
}

export async function newOnFront(
	opener: FrontOpener,
	cwd: string,
	lease: AgyMcpLease | undefined,
): Promise<{ readonly front: AgyProcess; readonly created: NewSessionResult } | Rejected> {
	const opened = await callOnFront(
		opener.front,
		opener.idle,
		(front) =>
			front.acp.rpc.request(
				"session/new",
				sessionOpenParams(front.agent, cwd, lease, opener.install.appendSystemPrompt),
				NewSessionResult,
				REQUEST_DEADLINE_MS,
				(late) => void dropSession(opener, front, late.sessionId),
			),
		(result) => result,
	);
	if (isRejected(opened)) return opened;
	opener.catalogs.frontAnswered(opened.result);
	if (!opened.result.ok) return refusalOf("could not open a session", opened.result.failure);
	return { front: opened.front, created: opened.result.result };
}

/** A session agy made for the bridge that no host will hold. */
export async function dropSession(opener: FrontOpener, agy: AgyProcess, sessionId: string): Promise<void> {
	await closeIfOffered(agy, sessionId);
	deleteConversation(opener, sessionId);
}

/** The conversation agy made on disk for a session nobody prompted, deleted without waiting. */
export function deleteConversation(opener: FrontOpener, sessionId: string): void {
	if (opener.cleanup !== undefined) void Promise.resolve(opener.cleanup(sessionId)).catch(() => undefined);
}

/** A load agy answers after its deadline is closed again unless the bridge has meanwhile hosted the session. */
export async function loadOnFront(
	opener: FrontOpener,
	sessionId: string,
	cwd: string,
	lease: AgyMcpLease | undefined,
	unhosted: () => boolean,
): Promise<{ readonly front: AgyProcess; readonly loaded: Loaded } | Rejected> {
	const opened = await callOnFront(
		opener.front,
		opener.idle,
		(front) =>
			loadSession(
				front.acp.rpc,
				{ sessionId, ...sessionOpenParams(front.agent, cwd, lease, opener.install.appendSystemPrompt) },
				{
					late: () => {
						if (unhosted()) void closeIfOffered(front, sessionId);
					},
				},
			),
		(result) => result.loaded,
	);
	if (isRejected(opened)) return opened;
	opener.catalogs.frontAnswered(opened.result.loaded);
	return { front: opened.front, loaded: opened.result };
}
