import { ACCEPTED, rejected } from "../../../adapter-kit/rejections";
import type {
	ActionResult,
	CatalogSink,
	ForkPoint,
	NewSessionResult,
	SessionParent,
	SessionRef,
} from "../../../contract";
import { AnyResult, AUTH_REQUIRED, ForkSessionResult, isOffered, RESOURCE_NOT_FOUND } from "../acp/frames";
import type { RpcFailure, RpcResult } from "../acp/rpc";
import type { AgyProcess } from "../agy-process";
import type { ConversationCleaner } from "../cli-ops";
import type { ShortJobs } from "../jobs";
import { summaryOf, unstoredRow } from "../store/list";
import type { MadeSessions } from "../store/made";
import { type AgySessions, notFound } from "../store/sessions";
import type { AgyTranscripts } from "../store/transcript";
import type { AgyHosts } from "./hosts";
import { isLockableId } from "./lock";

const METHOD_NOT_FOUND = -32601;

export interface MutationsDeps {
	readonly jobs: ShortJobs;
	readonly hosts: AgyHosts;
	readonly sessions: AgySessions;
	readonly transcripts: AgyTranscripts;
	readonly made: MadeSessions;
	readonly catalog: CatalogSink;
	readonly voidDir: string;
	readonly now: () => number;
	readonly cleaner: ConversationCleaner | undefined;
}

export async function forkSession(
	deps: MutationsDeps,
	ref: SessionRef,
	at: ForkPoint | undefined,
): Promise<NewSessionResult> {
	if (ref.backend !== "antigravity" || !isLockableId(ref.sessionId)) return notFound(ref.sessionId);
	if (at !== undefined) {
		return rejected("unsupported", "Antigravity only supports forking from the end of a session");
	}
	const { sessionId } = ref;
	const hosted = deps.hosts.host(sessionId);
	if (hosted !== undefined && !hosted.idle()) return rejected("busy", "the session has work under way");
	const source = hosted === undefined ? await locateForFork(deps, sessionId) : { rpcCwd: hosted.cwd ?? deps.voidDir };
	if ("rejection" in source) return source;
	const fork = (agy: AgyProcess) => forkOn(agy, sessionId, source.rpcCwd);
	const forked = hosted === undefined ? await deps.jobs.run(fork) : await hosted.busyWith(fork);
	if (!forked.ok) return forkFailure(sessionId, forked.failure);
	const forkedId = forked.result.sessionId;
	const parent: SessionParent = { kind: "fork", session: ref };
	const atTime = deps.now();
	deps.made.note(forkedId, { cwd: source.rpcCwd }, atTime, undefined, parent, true);
	deps.sessions.invalidate();
	const row = unstoredRow(
		forkedId,
		{ at: atTime, options: { cwd: source.rpcCwd }, forked: true, parent },
		deps.voidDir,
	);
	deps.catalog.emit({ type: "session_updated", summary: summaryOf(row, "broski", parent) });
	return { status: "accepted", session: { backend: "antigravity", sessionId: forkedId } };
}

export async function deleteSession(deps: MutationsDeps, ref: SessionRef): Promise<ActionResult> {
	if (ref.backend !== "antigravity" || !isLockableId(ref.sessionId)) return notFound(ref.sessionId);
	const { sessionId } = ref;
	if (deps.hosts.heldElsewhere(sessionId)) {
		return rejected("busy", "This conversation is open in a terminal `agy`; close it there before deleting.");
	}
	const hosted = deps.hosts.host(sessionId);
	if (hosted !== undefined && !hosted.idle()) {
		return rejected("busy", "the session has work under way");
	}
	const listed = hosted === undefined ? await deps.sessions.locate(sessionId) : undefined;
	if (listed !== undefined && !listed.ok) {
		return rejected("backend_error", `Antigravity could not list its sessions: ${listed.failure.message}`);
	}
	if (hosted === undefined && listed?.result === undefined) return notFound(sessionId);
	const storedOnDisk =
		hosted !== undefined || listed?.result?.unstored === undefined || deps.made.get(sessionId)?.forked === true;
	if (storedOnDisk && deps.cleaner === undefined) {
		return rejected("backend_error", "Antigravity CLI is not available to delete this session");
	}
	await deps.hosts.closeSession(sessionId);
	if (storedOnDisk && deps.cleaner !== undefined) {
		const cleaned = await deps.cleaner(sessionId);
		if (!cleaned.ok) return rejected("backend_error", `Antigravity could not delete the session: ${cleaned.message}`);
	}
	deps.made.remove(sessionId);
	deps.sessions.invalidate();
	deps.transcripts.forget(sessionId);
	deps.catalog.emit({ type: "session_removed", session: ref });
	return ACCEPTED;
}

/**
 * `session/fork` and `session/close` of the fork, on the process that holds the source: the front's for a session the
 * bridge hosts, since a second `agy` may replay a held conversation without its latest turn.
 */
async function forkOn(agy: AgyProcess, sessionId: string, cwd: string): Promise<RpcResult<ForkSessionResult>> {
	const sessions = agy.agent.agentCapabilities?.sessionCapabilities;
	if (!isOffered(sessions?.fork)) {
		return { ok: false, failure: { code: METHOD_NOT_FOUND, message: "this agy does not support session/fork" } };
	}
	const result = await agy.acp.rpc.request("session/fork", { sessionId, cwd, mcpServers: [] }, ForkSessionResult);
	if (result.ok && isOffered(sessions?.close)) {
		await agy.acp.rpc.request("session/close", { sessionId: result.result.sessionId }, AnyResult);
	}
	return result;
}

async function locateForFork(deps: MutationsDeps, sessionId: string) {
	const found = await deps.sessions.locate(sessionId);
	if (!found.ok) return rejected("backend_error", `Antigravity could not list its sessions: ${found.failure.message}`);
	if (found.result === undefined || found.result.unstored !== undefined) return notFound(sessionId);
	return { rpcCwd: found.result.cwd ?? deps.voidDir };
}

function forkFailure(sessionId: string, failure: RpcFailure) {
	if (failure.code === METHOD_NOT_FOUND) return rejected("unsupported", failure.message);
	if (failure.code === RESOURCE_NOT_FOUND || /not found/i.test(failure.message)) return notFound(sessionId);
	if (failure.code === AUTH_REQUIRED)
		return rejected("auth", `Antigravity could not fork the session: ${failure.message}`);
	return rejected("backend_error", `Antigravity could not fork the session: ${failure.message}`);
}
