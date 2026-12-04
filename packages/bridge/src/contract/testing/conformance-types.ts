import type { AgentBackend, BackendHost } from "../backend";
import type { Attachment } from "../content";
import type { CommandId, SessionRef } from "../ids";
import type { InteractionKind } from "../interactions";

export type Feature = "thinking" | "usage" | "plan_proposal" | "children";

/**
 * What the next run of a session must do (see the contract README, "Conformance"). `hold`, `background` and
 * `echo_model` wait at their hold until aborted or `release`d; the others end on their own.
 */
export type Scenario =
	| { kind: "reply" }
	| { kind: "tool" }
	| { kind: "hold" }
	| { kind: "interaction"; interaction: InteractionKind }
	| { kind: "feature"; feature: Feature }
	/** Leaves two tasks running in the background, which go on until each is stopped, then holds. */
	| { kind: "background" }
	/** Two model requests, each answering with one text block that is exactly the id of the model it ran with. */
	| { kind: "echo_model" };

/** A user message as it reached the model. */
export interface DeliveredInput {
	readonly text: string;
	readonly attachments: readonly Attachment[];
	readonly command?: CommandId;
}

/** Makes a backend behave the way a rule needs. Every adapter has one. */
export interface ConformanceDriver {
	/** A directory holding a file named `README.md`, which attachments point at. */
	readonly cwd: string;
	/** Another directory, whose sessions a listing of `cwd` must leave out. */
	readonly otherCwd: string;
	/** Makes at least `count` finished sessions exist in `cwd`. */
	seedSessions(cwd: string, count: number): Promise<void>;
	/**
	 * False when this backend cannot produce `scenario`. A rule fails on it for `reply`, `tool`, `hold` and whatever the
	 * backend declares; only `echo_model` may be declined, and the rule then checks what it can without it.
	 */
	arrange(session: SessionRef, scenario: Scenario): Promise<boolean>;
	/** Lets a `hold` go on. */
	release(session: SessionRef): Promise<void>;
	/**
	 * Why the run arranged to raise an interaction of `kind` ended without raising it, as the agent's own records show
	 * (such as its own permission policy running the tool unasked); absent, or undefined, when the driver cannot tell.
	 */
	unasked?(session: SessionRef, kind: InteractionKind): Promise<string | undefined>;
	/** Resolves once everything asked of the backend so far has emitted all it will, short of a hold, a human or a run still going. */
	quiesce(): Promise<void>;
	/** The latest user input of the session as it reached the model. */
	delivered(session: SessionRef): Promise<DeliveredInput | undefined>;
	/** Another client of the backend runs one reply in the session; false when no other client can. */
	runExternally(session: SessionRef): Promise<boolean>;
	/**
	 * Another client of the backend raises an ask of a declared kind in a session it owns, one this bridge opens without
	 * `control` but whose asks it answers (`OpenSession.answer`, such as a terminal's permission prompt). Absent, or
	 * undefined, when the backend has no such session; a backend that has them must offer it.
	 */
	watchedAsk?(): Promise<SessionRef | undefined>;
	/** The bridge restarts: the current backend is disposed and a new one starts over the same backend state. */
	restart(host: BackendHost): Promise<AgentBackend>;
	/**
	 * Runs go on through a restart of the bridge, and the new backend reports each under a new `RunId`; false when a run
	 * ends with the bridge. The phone needs no capability for it: the reopened snapshot says which happened.
	 */
	readonly runsSurviveRestart: boolean;
	/** Whether `fork` supports a mid-conversation `ForkPoint`; absent or true means it does. */
	readonly forkAtItem?: boolean;
}

export interface ConformanceInstance {
	readonly backend: AgentBackend;
	readonly driver: ConformanceDriver;
}

/** A fresh backend and its driver; every rule gets its own. */
export type ConformanceFactory = (host: BackendHost) => Promise<ConformanceInstance>;
