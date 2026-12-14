/**
 * The prompts the phone sent through a terminal, until the terminal echoes them as user messages: by their text, or, for
 * a template or skill, as the first user message of the run the terminal says it started (`agent_start`'s
 * `clientRequestId`, `extension/phone-run.ts`), which Pi wrote as its expansion (pi-coding-agent 1.10.0
 * `dist/core/agent-session.js:1802-1807`).
 */

import { type ClientRequestId, type ImageRef, MAX_LIST_ITEMS } from "../../../contract";

export interface ClaimedPrompt {
	readonly clientRequestId: ClientRequestId;
	readonly images: readonly ImageRef[];
}

interface Sent {
	readonly clientRequestId: ClientRequestId;
	readonly text: string;
	readonly images: readonly ImageRef[];
	/** It was sent to an idle terminal, so it starts the run. */
	readonly startsRun: boolean;
	/** A template or a skill, which Pi expands into other text. */
	readonly expands: boolean;
}

export class SentPrompts {
	private sent: Sent[] = [];
	/** The prompt the run under way started from, until its first user message. */
	private named: ClientRequestId | undefined;

	add(
		clientRequestId: ClientRequestId,
		text: string,
		startsRun: boolean,
		images: readonly ImageRef[] = [],
		expands = false,
	): void {
		this.sent.push({ clientRequestId, text, images, startsRun, expands });
		if (this.sent.length > MAX_LIST_ITEMS) this.sent.shift();
	}

	get startsRun(): boolean {
		return this.sent.some((prompt) => prompt.startsRun);
	}

	/**
	 * A run started, from the prompt `named` when the terminal said so. A template or skill sent to start a run is no
	 * longer waited for unless it is the one named: Pi dropped it, queued it into this run as text the phone never sent,
	 * or the extension is older than v11 and names no run.
	 */
	runStarted(named: ClientRequestId | undefined): void {
		this.named = named;
		this.sent = this.sent.filter((prompt) => !(prompt.startsRun && prompt.expands) || prompt.clientRequestId === named);
	}

	/** The prompt a user message is the echo of; the prompt is no longer waited for. */
	claim(text: string): ClaimedPrompt | undefined {
		const named = this.named;
		this.named = undefined;
		let index = this.sent.findIndex((prompt) => prompt.text === text);
		if (index < 0 && named !== undefined) index = this.sent.findIndex((prompt) => prompt.clientRequestId === named);
		if (index < 0) return undefined;
		const [claimed] = this.sent.splice(index, 1);
		return claimed === undefined ? undefined : { clientRequestId: claimed.clientRequestId, images: claimed.images };
	}

	/** The terminal did not take the prompt. */
	forget(clientRequestId: ClientRequestId): void {
		this.sent = this.sent.filter((prompt) => prompt.clientRequestId !== clientRequestId);
	}

	/** The run ended: what was sent for it and never echoed was not taken. */
	clear(): void {
		this.sent = [];
		this.named = undefined;
	}
}
