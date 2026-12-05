// Which run the phone's template or skill started, so the bridge gives that run's first user message, Pi's expansion of
// it, the phone's `clientRequestId`. Pi tells an extension neither which prompt starts a run nor that it dropped one
// this extension's `input` handler passed: a later `input` handler that handles it, or a model with no key, ends it
// with no run and no event (pi-coding-agent 1.8.0 `dist/core/agent-session.js:1751, 1774-1777`). A later handler may
// also rewrite a prompt (`dist/core/extensions/runner.js:1233-1236`), so the text this handler saw is not always the
// text a run starts from (`before_agent_start`'s `prompt`, after every handler and the expansion,
// `agent-session.js:1779-1785`). So a run is named for the phone only when its prompt is exactly what Pi makes of the
// phone's text (`prompt-expansion.ts`), the phone's text passed this handler, and no other prompt passed it since the
// phone sent that text. When in doubt the run gets no id: the phone then shows its prompt twice, and never a message
// that is not its own as its own.
import type { BeforeAgentStartEvent, InputEvent } from "@earendil-works/pi-coding-agent";
import type { PromptMatch } from "./prompt-expansion";

interface Pending {
	readonly id: string;
	readonly text: string;
	readonly matches: PromptMatch;
	seen: boolean;
}

export class PhoneRun {
	private pending: Pending | undefined;
	/** The other prompts that passed the `input` handler since the phone sent its text. */
	private others = 0;
	private named: string | undefined;

	/** The phone sent `text`, which Pi expands, to the idle terminal; `matches` tells Pi's expansion of it. */
	sent(id: string, text: string, matches: PromptMatch): void {
		this.pending = { id, text, matches, seen: false };
		this.others = 0;
	}

	/** A prompt passed this extension's `input` handler. */
	passed(event: Pick<InputEvent, "text" | "source">): void {
		const pending = this.pending;
		if (pending && !pending.seen && event.source === "extension" && event.text === pending.text) pending.seen = true;
		else this.others++;
	}

	/** Pi starts a run (`before_agent_start`): from a user message, or from an extension's custom message. */
	starting(event: BeforeAgentStartEvent): void {
		const pending = this.pending;
		const phones =
			event.messageType === "user" && pending?.seen === true && this.others === 0 && pending.matches(event.prompt);
		this.named = phones ? pending.id : undefined;
		this.pending = undefined;
	}

	/** The phone's id for the run starting now (`agent_start`), told once. */
	take(): string | undefined {
		const named = this.named;
		this.named = undefined;
		return named;
	}

	reset(): void {
		this.pending = undefined;
		this.others = 0;
		this.named = undefined;
	}
}
