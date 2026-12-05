// Which run the phone's template or skill started, so the bridge gives that run's first user message, Pi's expansion of
// it, the phone's `clientRequestId`. Pi tells an extension neither which prompt starts a run nor that it dropped one: an
// `input` handler that handles it, or a model with no key, ends it with no run (pi-coding-agent 1.8.0
// `dist/core/agent-session.js:1751, 1774-1777`), and a prompt of the terminal's own may start the run first, which
// queues the phone's (`:1757-1762`). So a run is the phone's only when the phone's text passed this extension's `input`
// handler as the only prompt given with no run under way since the last run began, and the run starts from a user
// message.
import type { InputEvent } from "@earendil-works/pi-coding-agent";

interface Pending {
	readonly id: string;
	readonly text: string;
	seen: boolean;
}

export class PhoneRun {
	private pending: Pending | undefined;
	/** The prompts that passed the `input` handler with no run under way since the last run began. */
	private inputs = 0;
	private named: string | undefined;

	/** The phone sent `text`, which Pi expands, to the idle terminal. */
	sent(id: string, text: string): void {
		this.pending = { id, text, seen: false };
	}

	/** A prompt passed this extension's `input` handler; one given while a run streams is queued into that run. */
	passed(event: Pick<InputEvent, "text" | "source" | "streamingBehavior">): void {
		if (event.streamingBehavior !== undefined) return;
		this.inputs++;
		const pending = this.pending;
		if (pending && event.source === "extension" && event.text === pending.text) pending.seen = true;
	}

	/** Pi starts a run (`before_agent_start`): from a user message, or from an extension's custom message. */
	starting(fromUser: boolean): void {
		this.named = fromUser && this.inputs === 1 && this.pending?.seen === true ? this.pending.id : undefined;
		this.pending = undefined;
		this.inputs = 0;
	}

	/** The phone's id for the run starting now (`agent_start`), told once. */
	take(): string | undefined {
		const named = this.named;
		this.named = undefined;
		return named;
	}

	reset(): void {
		this.pending = undefined;
		this.inputs = 0;
		this.named = undefined;
	}
}
