/**
 * The prompts the phone sent through a terminal, until the terminal echoes them as user messages: by their text, or, for
 * a template or skill the phone started a run with, as the run's first user message, which Pi wrote as its expansion
 * (pi-coding-agent 1.8.0 `dist/core/agent-session.js:1781-1786`).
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
	private firstOfRun = false;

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

	/** A run started: its first user message may be a prompt's expansion. */
	runStarted(): void {
		this.firstOfRun = true;
	}

	/** The prompt a user message is the echo of; the prompt is no longer waited for. */
	claim(text: string): ClaimedPrompt | undefined {
		const first = this.firstOfRun;
		this.firstOfRun = false;
		let index = this.sent.findIndex((prompt) => prompt.text === text);
		if (index < 0 && first) index = this.sent.findIndex((prompt) => prompt.startsRun && prompt.expands);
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
	}
}
