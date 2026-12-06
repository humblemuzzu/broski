/**
 * One `query()` and what keeps it alive: its open inbox (D1), the single consumer loop over its frames, and the CLI it
 * drives, which its holder runs (`held-process.ts`).
 */

import type { Options, Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk } from "../ports/sdk";
import { createInbox, type Inbox } from "../process/inbox";
import { consume, type FrameSink } from "./consumer";
import type { HeldProcess } from "./held-process";
import { PROCESS_END_DEADLINE_MS, within } from "./shutdown";

export class HostProcess {
	readonly query: Query;
	private readonly inbox: Inbox;
	private readonly consumer: Promise<void>;
	private closing = false;

	constructor(
		sdk: ClaudeSdk,
		options: Options,
		sink: FrameSink,
		private readonly held: HeldProcess,
	) {
		this.inbox = createInbox();
		this.query = sdk.query({
			prompt: this.inbox.iterable,
			options: { ...options, spawnClaudeCodeProcess: (spawn) => held.spawned(spawn) },
		});
		this.consumer = consume(this.query, sink);
	}

	/** True once `close` or `release` was called: the end of the loop is then expected. */
	get isClosing(): boolean {
		return this.closing;
	}

	/** The CLI's own pid, once its holder said it: its register entry is this bridge's (D28). */
	get cliPid(): number | undefined {
		return this.held.cliPid;
	}

	/** This bridge lost the CLI while it runs on under its holder (`replaced`: another bridge took it). */
	get lost(): { readonly replaced: boolean } | undefined {
		return this.held.lost;
	}

	push(message: SDKUserMessage): void {
		this.inbox.push(message);
	}

	/** Stdin EOF, then the SDK's SIGTERM and SIGKILL; never throws. */
	close(): void {
		if (this.closing) return;
		this.closing = true;
		this.inbox.end();
		try {
			this.query.close();
		} catch {
			/* the process is gone already */
		}
	}

	/** As `close`, with the holder's ladder ending the CLI (D33); resolves once the consumer saw it end. */
	async stop(): Promise<void> {
		this.close();
		await Promise.all([this.held.stop(), this.closed()]);
	}

	/** This bridge lets go: the CLI runs on under its holder, for a bridge that takes it over. */
	release(): void {
		if (this.closing) return;
		this.closing = true;
		this.held.release();
		this.inbox.end();
	}

	/** Resolves once the consumer saw the process end, or after the deadline. */
	async closed(): Promise<void> {
		await within(this.consumer, PROCESS_END_DEADLINE_MS, undefined);
	}
}
