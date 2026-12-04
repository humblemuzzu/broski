/** What a host is started with, what it asks of the registry, and the control its views share. */

import type { ActionResult, QueueItemId, SessionControl, SessionId, SessionSnapshot, TaskId } from "../../../contract";
import type { Held } from "./holder-starts";
import type { SessionHost } from "./host";

export interface HostStart {
	readonly sessionId: SessionId;
	readonly cwd: string;
	/** True for a session that exists: `resume`; false: `sessionId` (D2). */
	readonly resume: boolean;
	/** The open snapshot: the model, the thinking and the modes the session starts in. */
	readonly snapshot: SessionSnapshot;
	/** The newest chain entry before this host; null for a session with none, undefined when it could not be read. */
	readonly tail: string | null | undefined;
	/** The model the person named, if they did. */
	readonly model?: string;
	/** The CLI an earlier bridge's holder kept running for the session, which this host takes over (D32). */
	readonly held?: Held;
	/** The session's holder died with its CLI mid-turn: the first process re-runs that turn (D32). */
	readonly interruptedTurn?: boolean;
}

export interface HostHooks {
	/** The host is idle and detached past the grace: the registry ends it. */
	idle(host: SessionHost): void;
	/** The host ended: the registry forgets it. */
	forget(host: SessionHost): void;
	/** The host's process is gone: its register entry with it, it no longer counts as hosted (D28). */
	released(host: SessionHost): void;
	/** The conversation went on under a new session id (`/clear`). */
	renamed(host: SessionHost, previous: SessionId): void;
	/** The host lost its CLI, which runs on under its holder (`replaced`: another bridge took it). */
	lost(host: SessionHost, replaced: boolean): void;
}

/** `SessionControl` with the methods a session this bridge hosts always has. */
export type HostControl = Omit<SessionControl, "compact" | "cancelQueued" | "stopTask"> & {
	compact(instructions: string | undefined): Promise<ActionResult>;
	cancelQueued(id: QueueItemId): Promise<ActionResult>;
	stopTask(id: TaskId): Promise<ActionResult>;
};
