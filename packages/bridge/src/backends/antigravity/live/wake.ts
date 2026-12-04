/**
 * When a run agy started itself is over. agy wakes with no `session/prompt` when a daemon it started (a dev server)
 * ends after its turn: the daemon's `tool_call_update`, then a model step of agy's own, closed by a `usage_update`, and
 * no answer, there being no prompt to answer (agy 1.5.24, run: a daemon `sleep 20 && echo server-exited`). So the run
 * is over once a step has ended and agy has shown nothing more for `quietMs`, with no tool of the run's running and no
 * ask waiting, since a tool's end starts agy's next step; and after `silentMs` of nothing at all whatever the step,
 * unless a tool still runs or an ask waits on the person, as a run the person started has no deadline either.
 */

import type { Clock } from "../../../adapter-kit/clock";
import type { SessionUpdate } from "../acp/frames";

export interface WakeBounds {
	readonly quietMs: number;
	readonly silentMs: number;
}

export const WAKE: WakeBounds = { quietMs: 2_000, silentMs: 120_000 };

/** What agy streams as a step: text, thinking, a tool call. */
export function isStepOutput(update: SessionUpdate): boolean {
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
		case "agent_thought_chunk":
			return update.content.type === "text" && update.content.text !== undefined && update.content.text !== "";
		case "tool_call":
		case "tool_call_update":
			return true;
		default:
			return false;
	}
}

export interface WakeDeps {
	readonly clock: Clock;
	readonly bounds: WakeBounds;
	/** A tool of the run's runs, or an ask waits: the run goes on. */
	readonly working: () => boolean;
	readonly asking: () => boolean;
	readonly over: () => void;
}

export class Wake {
	private cancelQuiet: () => void = () => undefined;
	private cancelSilence: () => void = () => undefined;

	constructor(private readonly deps: WakeDeps) {
		this.output();
	}

	/** agy sent something of the run's: a step is under way. */
	output(): void {
		this.cancelQuiet();
		this.cancelSilence();
		this.cancelSilence = this.deps.clock.after(this.deps.bounds.silentMs, () => {
			if (this.deps.working() || this.deps.asking()) this.output();
			else this.deps.over();
		});
	}

	/** agy ended a model step (its `usage_update`), or the person stopped the run. */
	stepEnded(): void {
		this.cancelQuiet();
		this.cancelQuiet = this.deps.clock.after(this.deps.bounds.quietMs, () => {
			if (!this.deps.working() && !this.deps.asking()) this.deps.over();
		});
	}

	stop(): void {
		this.cancelQuiet();
		this.cancelSilence();
	}
}
