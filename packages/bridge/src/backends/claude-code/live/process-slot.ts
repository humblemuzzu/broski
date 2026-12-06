/**
 * The host's CLI process: started when none runs (first, or after it ended), and the one place that holds it. A start
 * is done once the CLI answered `initialize`; a CLI that refuses to start rejects the start in the phone's words (D1),
 * except a refusal of the bridge's MCP server alone, after which the start is made once more without it (D5).
 */

import type {
	Options,
	Query,
	SDKControlInitializeResponse,
	SDKMessage,
	SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { CLOSED, isRejected, rejected } from "../../../adapter-kit/rejections";
import type { Rejected } from "../../../contract";
import { cliStartFailure, type StartupFailure, startRejected, startupFailureOf } from "../models/startup-failures";
import type { ClaudeSdk } from "../ports/sdk";
import type { Clock } from "../ports/time";
import { initializeDeadline, initializedBy } from "../process/startup-wait";
import type { FrameSink } from "./consumer";
import { errorText } from "./error-text";
import type { HeldProcess } from "./held-process";
import { HostProcess } from "./host-process";

export interface ProcessSlotDeps {
	readonly sdk: ClaudeSdk;
	readonly clock: Clock;
	/** The options a process starts with, from the session's state now; the bridge's MCP server only when `bridgeMcp`. */
	readonly launch: (bridgeMcp: boolean) => Promise<Options | Rejected>;
	/** The CLI refused a launch for the MCP server it carried (`sideload_flags_disabled`). */
	readonly sideloadRefused: () => void;
	readonly finished: () => boolean;
	readonly frame: (message: SDKMessage) => void;
	readonly fault: (error: unknown) => void;
	readonly ended: (process: HostProcess, error: unknown) => void;
	/** A launch that started no process: what it was given for the process is let go. */
	readonly unlaunched: () => void;
	readonly initialized: (init: SDKControlInitializeResponse) => void;
	/** Who runs the next process: a new holder, or (`adopted`) the CLI a holder kept for this host. */
	readonly held: () => { readonly process: HeldProcess; readonly adopted: boolean };
}

interface StartFailure {
	readonly rejected: Rejected;
	/** Managed settings refused the launch only for the MCP server it carried; one without it is not refused. */
	readonly sideloadRefused?: boolean;
}

export class ProcessSlot {
	private process: HostProcess | undefined;
	private starting: Promise<Rejected | undefined> | undefined;

	constructor(private readonly deps: ProcessSlotDeps) {}

	get query(): Query | undefined {
		return this.process?.query;
	}

	/** The process runs and has not been told to close. */
	get alive(): HostProcess | undefined {
		return this.process && !this.process.isClosing ? this.process : undefined;
	}

	/** The CLI's own pid, once known. */
	get cliPid(): number | undefined {
		return this.process?.cliPid;
	}

	push(message: SDKUserMessage): void {
		this.process?.push(message);
	}

	/** Starts a process unless one runs; `Rejected` when it cannot start. */
	ensure(): Promise<Rejected | undefined> {
		if (this.deps.finished()) return Promise.resolve(CLOSED);
		if (this.starting) return this.starting;
		if (this.alive) return Promise.resolve(undefined);
		this.starting = this.start().finally(() => {
			this.starting = undefined;
		});
		return this.starting;
	}

	/** True when `process` was the one the slot held; the slot is then empty. */
	release(process: HostProcess): boolean {
		if (this.process !== process) return false;
		this.process = undefined;
		return true;
	}

	/** Closes the process, if any; it is released when its consumer sees it end. */
	close(): void {
		this.process?.close();
	}

	/** Empties the slot and lets its CLI go on under its holder, for a bridge that takes it over. */
	letGo(): void {
		const process = this.process;
		this.process = undefined;
		process?.release();
	}

	/** Empties the slot and closes the process it held; `now`: by its holder's ladder, without the SDK's graces. */
	async end(now = false): Promise<void> {
		const process = this.process;
		this.process = undefined;
		if (now) {
			await process?.stop();
			return;
		}
		process?.close();
		await process?.closed();
	}

	private async start(): Promise<Rejected | undefined> {
		await this.process?.closed();
		let failure = await this.launch(true);
		if (failure?.sideloadRefused) {
			this.deps.sideloadRefused();
			failure = await this.launch(false);
		}
		if (failure) this.deps.unlaunched();
		return failure?.rejected;
	}

	private async launch(bridgeMcp: boolean): Promise<StartFailure | undefined> {
		const options = await this.deps.launch(bridgeMcp);
		if (isRejected(options)) return { rejected: options };
		return this.deps.finished() ? { rejected: CLOSED } : this.spawn(options);
	}

	/**
	 * Until the CLI answered `initialize`, a refusal's `result` is the start's answer rather than a turn's, and the
	 * process ending is the start failing rather than the session's process ending: neither reaches the host.
	 */
	private async spawn(options: Options): Promise<StartFailure | undefined> {
		const started: {
			process?: HostProcess;
			ready: boolean;
			refusal?: StartupFailure;
			exit?: { readonly error: unknown };
		} = { ready: false };
		const sink: FrameSink = {
			frame: (message) => {
				const refusal = started.ready || message.type !== "result" ? undefined : startupFailureOf(message);
				if (refusal !== undefined) started.refusal ??= refusal;
				else if (!this.deps.finished() && started.process === this.process) this.deps.frame(message);
			},
			fault: (error) => this.deps.fault(error),
			ended: (error) => {
				if (started.ready && started.process !== undefined) this.deps.ended(started.process, error);
				else started.exit = { error };
			},
		};
		const held = this.deps.held();
		try {
			started.process = new HostProcess(this.deps.sdk, options, sink, held.process);
		} catch (error) {
			held.process.release();
			return { rejected: rejected("backend_error", `Claude Code could not be started: ${errorText(error)}`) };
		}
		const spawned = started.process;
		this.process = spawned;
		const deadline = initializeDeadline(this.deps.clock);
		try {
			const init = await initializedBy(spawned.query, deadline);
			if (started.exit !== undefined) throw started.exit.error ?? new Error("Claude Code stopped");
			started.ready = true;
			this.announce(init);
			return this.deps.finished() ? { rejected: CLOSED } : undefined;
		} catch (error) {
			if (this.process === spawned) this.process = undefined;
			if (held.adopted) spawned.release();
			else spawned.close();
			await spawned.closed();
			if (this.deps.finished()) return { rejected: CLOSED };
			return {
				rejected: startRejected(cliStartFailure(error, started.refusal)),
				sideloadRefused: options.mcpServers !== undefined && started.refusal?.reason === "sideload_flags_disabled",
			};
		} finally {
			deadline.cancel();
		}
	}

	private announce(init: SDKControlInitializeResponse): void {
		try {
			this.deps.initialized(init);
		} catch {
			/* the catalogue's news is not worth a process */
		}
	}
}
