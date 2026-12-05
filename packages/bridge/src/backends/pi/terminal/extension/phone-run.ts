// Which run the phone's template or skill started, so the bridge gives that run's first user message, Pi's expansion of
// it, the phone's `clientRequestId`. Every run Pi starts from a user message starts from a prompt that passed every
// `input` handler, this extension's among them (pi-coding-agent 1.8.0 `dist/core/agent-session.js:1743-1764`), but Pi
// tells an extension neither which prompt, nor that it dropped one this handler passed: a later `input` handler that
// handles it, or a model with no key, ends it with no run and no event (`:1751, 1774-1777`). So the run is the phone's
// when the phone's text passed this handler, no other prompt Pi may expand passed it since the phone sent that text,
// and the run does not start from the text of a plain prompt that passed it. A prompt Pi may expand that passed before
// the phone's text, the phone's own earlier one among them, is taken as ended: one that a later `input` handler or Pi's
// check of the model's key (`:1789-1804`) still holds, and that starts its run first, takes the phone's id.
import type { BeforeAgentStartEvent, InputEvent } from "@earendil-works/pi-coding-agent";

/** Prompts remembered as passed; the oldest is forgotten first. */
const MAX_OTHERS = 16;

interface Pending {
	readonly id: string;
	readonly text: string;
	seen: boolean;
}

/** Pi expands a prompt that starts with `/` when it names a skill or a template (`agent-session.js:1780-1785`). */
function expandable(text: string): boolean {
	return text.startsWith("/");
}

export class PhoneRun {
	private pending: Pending | undefined;
	/** The other prompts that passed the `input` handler with no run under way since the last run began, as passed. */
	private others: string[] = [];
	private named: string | undefined;

	/** The phone sent `text`, which Pi expands, to the idle terminal. */
	sent(id: string, text: string): void {
		this.others = this.others.filter((other) => !expandable(other));
		this.pending = { id, text, seen: false };
	}

	/** A prompt passed this extension's `input` handler; one given while a run streams is queued into that run. */
	passed(event: Pick<InputEvent, "text" | "source" | "streamingBehavior">): void {
		if (event.streamingBehavior !== undefined) return;
		const pending = this.pending;
		if (pending && !pending.seen && event.source === "extension" && event.text === pending.text) {
			pending.seen = true;
			return;
		}
		this.others.push(event.text);
		if (this.others.length > MAX_OTHERS) this.others.shift();
	}

	/** Pi starts a run (`before_agent_start`): from a user message, or from an extension's custom message. */
	starting(event: BeforeAgentStartEvent): void {
		const another = event.messageType !== "user" || this.others.includes(event.prompt) || this.others.some(expandable);
		this.named = !another && this.pending?.seen === true ? this.pending.id : undefined;
		this.pending = undefined;
		this.others = [];
	}

	/** The phone's id for the run starting now (`agent_start`), told once. */
	take(): string | undefined {
		const named = this.named;
		this.named = undefined;
		return named;
	}

	reset(): void {
		this.pending = undefined;
		this.others = [];
		this.named = undefined;
	}
}
