import type { z } from "zod";
import type { Capabilities, SessionCapabilities } from "./capabilities";
import type { CatalogEvent } from "./catalog-events";
import type { ImageVariant } from "./content";
import type { EventEnvelope } from "./events";
import type { AttachmentId, BackendId, ModelId, QueueItemId, SessionRef, TaskId } from "./ids";
import type { ActionResult, PromptInput, PromptResult } from "./input";
import type { InteractionAnswer } from "./interaction-replies";
import type { ModeAxisId } from "./modes";
import type { PageRequest } from "./paging";
import { BackendDescriptor } from "./protocol";
import type {
	AttachmentReadResult,
	CommandsListResult,
	ModelsListResult,
	ModesListResult,
	SessionGetResult,
	SessionsListResult,
	TranscriptReadResult,
} from "./read-results";
import type { Rejected } from "./rejection";
import type { ForkPoint, NewSessionOptions, NewSessionResult, SessionQuery } from "./sessions";
import type { SessionSnapshot } from "./snapshot";
import type { BackendStatus } from "./status";

/** How an adapter presents its backend: the descriptor's own fields, checked when the backend starts. */
export const BackendMeta = BackendDescriptor.pick({ displayName: true, accentHex: true, iconHint: true });
export type BackendMeta = z.infer<typeof BackendMeta>;

/** Backend-wide news for the core. `emit` never throws. */
export interface CatalogSink {
	emit(event: CatalogEvent): void;
}

/** `includeUnavailable`: also the models the backend knows but cannot use now, each with its `unavailableReason`. */
export interface ModelListOptions {
	readonly includeUnavailable?: boolean;
}

/** An event as an adapter emits it; the core adds the session and `seq`. */
export type SinkRecord = Omit<EventEnvelope, "seq" | "session">;

/** The only way an open session reports what happens in it. `emit` never throws. */
export interface SessionSink {
	emit(record: SinkRecord): void;
}

export interface BackendHost {
	readonly catalog: CatalogSink;
}

export type BackendFactory = (host: BackendHost) => Promise<AgentBackend>;

/** The capabilities an adapter declares; `fork`, `rename` and `delete` are derived from the methods it implements. */
export type BackendTraits = Omit<Capabilities, "fork" | "rename" | "delete">;

export type OpenTarget = { kind: "existing"; session: SessionRef } | { kind: "new"; options: NewSessionOptions };

/**
 * What a terminal on the machine says of the program in front of it: the id of its foreground process group, and,
 * when its provider knows them, its folder and the agent it reports. The group holds the program the person started
 * and every process that program started without leaving it, so an agent started through a launcher (`npx`, a
 * wrapper script, a shell function) is in it as a child of the group's leader.
 */
export interface TerminalFacts {
	readonly group: number;
	readonly cwd?: string;
	readonly agent?: string;
}

/**
 * A backend's answer about a terminal's program: the session of its own the program runs, `undefined` when it runs
 * none, or `"unknown"` when the backend could not tell (a process listing that failed or ran out of time), which
 * leaves a link the daemon has as it is.
 */
export type Located = SessionRef | "unknown" | undefined;

/**
 * How a terminal on the machine goes on with a session the backend let go: the folder to run in (the session's own,
 * which the agent may need to find its transcript) and the command line that resumes it, the user's own CLI first.
 */
export interface TerminalResume {
	readonly cwd: string;
	readonly argv: readonly string[];
}

export type HandoffResult = ({ status: "accepted" } & TerminalResume) | Rejected;

export const HANDOFF_RELEASE_MS = 5_000;

/** A backend's yes to letting a session go, given with nothing changed (contract README rule 16). */
export interface HandoffOffer {
	readonly status: "accepted";
	readonly resume: TerminalResume;
	/**
	 * Ends the backend's process of the session without the idle grace and resolves once it is gone, within
	 * `HANDOFF_RELEASE_MS`; `busy` when the session was taken since the offer or the process outlived that.
	 */
	release(): Promise<ActionResult>;
}

/**
 * `snapshot` is the live state at the moment `open` resolves. Nothing is emitted into the sink
 * before that moment, and everything emitted after it applies on top of `snapshot`.
 */
export type OpenResult = { status: "accepted"; session: OpenSession; snapshot: SessionSnapshot } | Rejected;

/**
 * One backend, long-lived. Methods return expected failures as `Rejected`; a thrown error is an
 * adapter bug. An optional method that is absent is a capability the backend does not have.
 */
export interface AgentBackend {
	readonly id: BackendId;
	readonly meta: BackendMeta;
	readonly traits: BackendTraits;
	status(): Promise<BackendStatus>;
	/** Rejected `invalid_input` for a cursor this adapter did not mint. */
	listSessions(query: SessionQuery, page: PageRequest): Promise<SessionsListResult>;
	getSession(session: SessionRef): Promise<SessionGetResult>;
	/** Finished runs only: while an open session has an active run, its items are in `run.items` instead. */
	readTranscript(session: SessionRef, page: PageRequest): Promise<TranscriptReadResult>;
	/** The bytes behind an `ImageRef` the session's events or transcript named. */
	readAttachment(session: SessionRef, attachment: AttachmentId, variant?: ImageVariant): Promise<AttachmentReadResult>;
	listModels(cwd: string | undefined, options?: ModelListOptions): Promise<ModelsListResult>;
	listCommands(scope: { cwd?: string; session?: SessionRef }): Promise<CommandsListResult>;
	listModes(cwd: string | undefined): Promise<ModesListResult>;
	open(target: OpenTarget, sink: SessionSink): Promise<OpenResult>;
	rename?(session: SessionRef, title: string): Promise<ActionResult>;
	delete?(session: SessionRef): Promise<ActionResult>;
	fork?(session: SessionRef, at: ForkPoint | undefined): Promise<NewSessionResult>;
	/**
	 * The session of this backend a process of the terminal's foreground group runs, recognised the backend's own way
	 * (its register of running processes, a link from the program, a lock it holds), never one of the bridge's own
	 * processes. Cheap and bounded: the daemon asks again whenever the program in front changes and every few seconds.
	 */
	locate?(facts: TerminalFacts): Promise<Located>;
	/**
	 * Whether the session may go to a terminal, decided without ending or closing anything: `busy` while another process
	 * runs it, `not_found`, `unsupported` for one no CLI resumes, `backend_error` without the user's CLI. The core calls
	 * `release` only after closing the session's `OpenSession` (core README §27). Nothing is aborted or answered.
	 */
	handoff?(session: SessionRef): Promise<HandoffOffer | Rejected>;
	/** Closes every open session; nothing is emitted afterwards. */
	dispose(): Promise<void>;
}

export interface OpenSession {
	/** The session's identity now; a `session_replaced` event changes it. */
	readonly session: SessionRef;
	/** The live state now: the open snapshot with every event emitted since applied (`applyEvent`). */
	snapshot(): SessionSnapshot;
	/** Absent for a session that can only be watched. */
	readonly control?: SessionControl;
	/**
	 * Only on a session without `control` whose asks can still be answered here, such as a terminal's
	 * permission prompt; a session with `control` answers through `control.answer` and has no `answer`.
	 */
	answer?(answer: InteractionAnswer): Promise<ActionResult>;
	/**
	 * Detaches the sink: from the call on nothing is emitted, and `control` methods and `answer` reject `closed`.
	 * Aborts nothing; a run in progress goes on in the backend, and an ask it raises waits for the
	 * next `open`. Calling it again does nothing.
	 */
	close(): Promise<void>;
}

export interface SessionControl {
	/**
	 * Idempotent per `clientRequestId`: a repeat of an accepted prompt returns the first result and does
	 * nothing else. A rejection is not remembered, so the same id may be sent again once the cause is gone.
	 */
	prompt(input: PromptInput): Promise<PromptResult>;
	/** Ends the active run; accepted and without effect when there is none. */
	abort(): Promise<ActionResult>;
	answer(answer: InteractionAnswer): Promise<ActionResult>;
	/** Rejected `not_found` for a model `listModels` does not offer. */
	setModel(modelId: ModelId): Promise<ActionResult>;
	/** `value` must be one of the current model's `ThinkingSpec` option values. */
	setThinking(value: string): Promise<ActionResult>;
	/** `value` must be one of the axis's option values. */
	setMode(axis: ModeAxisId, value: string): Promise<ActionResult>;
	compact?(instructions: string | undefined): Promise<ActionResult>;
	cancelQueued?(id: QueueItemId): Promise<ActionResult>;
	/**
	 * Stops one task of `SessionSnapshot.backgroundTasks`, which leaves the list once it has stopped; rejected `not_found`
	 * for one the session does not list. A session that has it leaves its background tasks running when `abort` ends
	 * the run: each is stopped on its own.
	 */
	stopTask?(id: TaskId): Promise<ActionResult>;
}

export function backendCapabilities(backend: AgentBackend): Capabilities {
	return {
		...backend.traits,
		fork: backend.fork !== undefined,
		rename: backend.rename !== undefined,
		delete: backend.delete !== undefined,
	};
}

export function backendDescriptor(backend: AgentBackend): BackendDescriptor {
	return { id: backend.id, ...backend.meta, capabilities: backendCapabilities(backend) };
}

/** What takes answers to a session's asks. */
export interface SessionAnswerer {
	answer(answer: InteractionAnswer): Promise<ActionResult>;
}

/** The session's `control`, or the session itself when it answers without control; undefined when nothing answers. */
export function sessionAnswerer(session: OpenSession): SessionAnswerer | undefined {
	if (session.control) return session.control;
	return answersWithoutControl(session) ? session : undefined;
}

function answersWithoutControl(session: OpenSession): session is OpenSession & SessionAnswerer {
	return session.answer !== undefined;
}

export function sessionCapabilities(session: OpenSession): SessionCapabilities {
	return {
		controllable: session.control !== undefined,
		compact: session.control?.compact !== undefined,
		cancelQueued: session.control?.cancelQueued !== undefined,
		stopTask: session.control?.stopTask !== undefined,
		answer: sessionAnswerer(session) !== undefined,
	};
}
