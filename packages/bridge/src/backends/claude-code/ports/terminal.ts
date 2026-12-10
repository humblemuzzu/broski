/** Terminal sessions: watched, never written (D28), and the terminal permission hook (D29). */

import type { PermissionRequestHookInput, PermissionRequestHookSpecificOutput } from "@anthropic-ai/claude-agent-sdk";
import type { PresenceEvent } from "../../../adapter-kit/promotable-view";
import type { OpenResult, SessionId, SessionRef, SessionSink } from "../../../contract";
import type { LiveRow, StoredSession } from "./store";

export interface TerminalPresence {
	/**
	 * Another process runs a turn on the session: a live process the CLI's register names for it (this bridge's own never
	 * are) is not idle at its prompt, or a terminal's hook ask is raised on it.
	 */
	writing(sessionId: SessionId): Promise<boolean>;
}

export type TerminalPresenceEvent = PresenceEvent;

export interface TerminalWatch extends TerminalPresence {
	/** True when another process holds `sessionId` idle at its prompt (not running a turn). */
	hasIdleTerminal(sessionId: SessionId): Promise<boolean>;
	/** True when another process holds `sessionId` at all, read afresh: whatever its status, or a hook ask raised on it. */
	holds(sessionId: SessionId): Promise<boolean>;
	/** An `OpenSession` without `control`, fed by the live tail. */
	openWatchOnly(ref: SessionRef, stored: StoredSession, sink: SessionSink): Promise<OpenResult>;
	/** Notifies `listener` when another process starts or finishes a turn on `sessionId`, or exits. */
	watchPresence(sessionId: SessionId, listener: (event: TerminalPresenceEvent) => void): () => void;
	/** Flushes any final bytes written before the terminal holding `sessionId` exited and closes any open run. */
	finishExited(sessionId: SessionId): Promise<void>;
	/** The status the CLI's register gives a session another process holds. */
	row(sessionId: SessionId): LiveRow | undefined;
	/**
	 * The session a live `claude` in the process group `group` runs, as the CLI's register names it and the processes
	 * read again now; never a holder's own process. `"unknown"` when the processes could not be listed.
	 */
	locate(group: number): Promise<SessionId | "unknown" | undefined>;
	start(): Promise<void>;
	dispose(): Promise<void>;
}

export type TerminalPermissionDecision = PermissionRequestHookSpecificOutput["decision"];

/** Undefined: no decision. `hold` pins the session open (`BridgeCore.hold`) for an ask it raises; false: it could not. */
export type TerminalAskHandler = (
	ask: PermissionRequestHookInput,
	signal: AbortSignal,
	hold: () => Promise<boolean>,
) => Promise<TerminalPermissionDecision | undefined>;

export interface TerminalOptions {
	/** The server's hook receiver takes the adapter's handler here once, at start (D29). */
	readonly hookAsks?: (handler: TerminalAskHandler) => void;
}

/** What this bridge hosts: sessions, and the CLI processes its hosts' holders run (D28, D32). */
export interface Hosted {
	session(sessionId: SessionId): boolean;
	process(pid: number): boolean;
}
