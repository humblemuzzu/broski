/** The live sessions (`live/`, `process/`): what the backend and the asks reach them through. */

import type {
	AgentEvent,
	NativeIds,
	OpenResult,
	OpenTarget,
	Rejected,
	SessionId,
	SessionRef,
	SessionSink,
	SessionSnapshot,
	SessionSummary,
} from "../../../contract";
import type { ChildPart } from "../ids";
import type { LiveOverlay } from "./store";

/**
 * One open session's state (the kit's `LiveState`): every event goes through `emit`, so `snapshot()` stays exact. `at`
 * is when the event happened, if not now.
 */
export interface SessionEmitter {
	snapshot(): SessionSnapshot;
	emit(event: AgentEvent, native?: NativeIds, at?: number): void;
}

/**
 * Every session this bridge hosts (D1). `backend.ts` routes a child ref to `openChild` and a session a terminal is
 * writing to the terminal watch (D28) before it calls `open`.
 */
export interface LiveSessions extends LiveOverlay {
	/** A new session gets its id before it starts (D2) and is claimed in the owner journal once its CLI took it (D25). */
	open(target: OpenTarget, sink: SessionSink): Promise<OpenResult>;
	/** Watch-only; its parent's host forwards the child's live work while it runs it (D20). */
	openChild(ref: SessionRef, child: ChildPart, sink: SessionSink): Promise<OpenResult>;
	/** A host runs the session, or one that ended still has a process running it, or a holder left for it (D28, D32). */
	isHosted(sessionId: SessionId): boolean;
	/** `pid` is a CLI a host's holder runs (D28, D32). */
	isHostedProcess(pid: number): boolean;
	/** A live host of the session has work under way (a run, an ask, queued input, a background task). */
	busy(sessionId: SessionId): boolean;
	/** The working directory of a live hosted session, even before its first turn writes a transcript file. */
	cwdOf(sessionId: SessionId): string | undefined;
	/** A live hosted session's summary, used before the CLI has flushed the session's first transcript entry. */
	summary(sessionId: SessionId): SessionSummary | undefined;
	/** Ends the session's host, if any, before its file goes (D27). */
	end(sessionId: SessionId): Promise<void>;
	/**
	 * Ends the session's host now, its CLI by its holder's ladder, and resolves once every CLI this bridge ran for it has
	 * exited, so a terminal can resume it (D33); `busy` while the host has work under way or a CLI outlives
	 * `HANDOFF_RELEASE_MS`.
	 */
	handoff(sessionId: SessionId): Promise<Rejected | undefined>;
	/** Ends every host; nothing is emitted afterwards. */
	dispose(): Promise<void>;
}
