/**
 * D8: `run_started` on a send or an unprompted turn, `run_finished` on `session_state_changed{idle}`, at the `result`
 * of a turn a Stop interrupted, at a Stop that found no turn of the run under way (D9), or when the process ends. The
 * tracker keeps the run's facts (the transcript cut, the outcomes of its turns, whether a turn is under way, a Stop
 * asked for); the host orders what must close before `finish` (`run-end.ts`).
 */

import type { RunId, RunOutcome, RunTrigger } from "../../../contract";
import { mintRunId } from "../ids";
import type { SessionEmitter } from "../ports/live";
import type { TranscriptCut } from "../ports/store";

export interface ActiveRun {
	readonly runId: RunId;
	readonly trigger: RunTrigger;
	/** Undefined when the chain's newest entry was not known at the start. */
	readonly cut: TranscriptCut | undefined;
	/** One per `result` frame: a run holds several turns when the CLI chains them (D8). */
	readonly outcomes: RunOutcome[];
	/** A Stop was asked for while this run was active. */
	aborting: boolean;
	/** The CLI has begun a turn for this run (`running`, a stream frame). */
	started: boolean;
	/** One of the run's turns is under way: from its first main-thread frame to its `result`. */
	inTurn: boolean;
	/** The run is a `/compact` and nothing else: ending it ends the compaction. */
	readonly compactOnly: boolean;
}

export class RunTracker {
	private active: ActiveRun | undefined;

	/**
	 * `tail`: the newest chain entry now (null: none; undefined: not known). `adoptedStart`: when the run a holder's replay
	 * begins started, which is the first run this tracker starts (D32).
	 */
	constructor(
		private readonly live: SessionEmitter,
		private tail: string | null | undefined,
		private adoptedStart?: number,
	) {}

	get current(): ActiveRun | undefined {
		return this.active;
	}

	activeRunId(): RunId | undefined {
		return this.active?.runId;
	}

	/**
	 * Every `user` and `assistant` frame of the main thread is a chain entry with its own uuid: the cut of the run
	 * after it (D26).
	 */
	noteEntry(uuid: string): void {
		this.tail = uuid;
	}

	/** A new conversation under a new session id: its chain is empty. */
	resetChain(): void {
		this.tail = null;
	}

	cut(): TranscriptCut | undefined {
		return this.active?.cut;
	}

	/** Emits `run_started`; the cut is the chain as it stands now, before the run writes anything. */
	start(trigger: RunTrigger, compactOnly = false): ActiveRun {
		const run: ActiveRun = {
			runId: mintRunId(),
			trigger,
			cut: this.tail === undefined ? undefined : { lastUuidBefore: this.tail },
			outcomes: [],
			aborting: false,
			started: false,
			inTurn: false,
			compactOnly,
		};
		this.active = run;
		const at = this.adoptedStart;
		this.adoptedStart = undefined;
		this.live.emit({ type: "run_started", runId: run.runId, trigger }, undefined, at);
		return run;
	}

	noteTurn(outcome: RunOutcome): void {
		const run = this.active;
		if (!run) return;
		run.outcomes.push(outcome);
		run.inTurn = false;
	}

	markAborting(): void {
		if (this.active) this.active.aborting = true;
	}

	/** True the first time the CLI shows it has begun the run's turn. */
	markStarted(): boolean {
		const run = this.active;
		if (!run || run.started) return false;
		run.started = true;
		return true;
	}

	/** A main-thread frame of one of the run's turns: the turn is under way until its `result` (`noteTurn`). */
	markInTurn(): void {
		if (this.active) this.active.inTurn = true;
	}

	/**
	 * `run` is still active, a turn of it has ended, and no turn has begun since: what holds it open is background work,
	 * which a Stop spares (D9).
	 */
	turnsOver(run: ActiveRun): boolean {
		return this.active === run && run.outcomes.length > 0 && !run.inTurn;
	}

	/** Emits `run_finished` and ends the run; the outcome is `outcomeOf` unless the caller knows better. */
	finish(outcome: RunOutcome = this.outcomeOf()): RunId | undefined {
		const run = this.active;
		if (!run) return undefined;
		this.active = undefined;
		this.live.emit({ type: "run_finished", runId: run.runId, outcome });
		return run.runId;
	}

	/**
	 * A turn the person stopped makes the run `aborted`; otherwise the first turn that did not complete decides; a run
	 * whose Stop left no result is `aborted` too.
	 */
	outcomeOf(): RunOutcome {
		const run = this.active;
		if (!run) return { kind: "completed" };
		const aborted = run.outcomes.find((outcome) => outcome.kind === "aborted");
		if (aborted) return aborted;
		if (run.aborting && run.compactOnly) return { kind: "aborted" };
		const failed = run.outcomes.find((outcome) => outcome.kind !== "completed");
		if (failed) return failed;
		return run.aborting && run.outcomes.length === 0 ? { kind: "aborted" } : { kind: "completed" };
	}
}
