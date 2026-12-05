/**
 * The holder's record of a session since it was last at rest (`system/session_state_changed` `idle`), for a bridge
 * that takes it over: replayed through a fresh `query()` (`Options.spawnClaudeCodeProcess`), it rebuilds the run under
 * way, its tool calls and the asks the CLI is still blocked on. The CLI never echoes a prompt on stdout, so the
 * bridge's own sends (`user` lines on stdin) are kept in their place too: the replayed run then carries its prompt.
 * Not kept: the answers to the dead bridge's control requests (`control_response`), which only that bridge could match,
 * and `keep_alive`. An ask goes once a bridge answers it or the CLI withdraws it (`control_cancel_request`); at rest the
 * record starts over, keeping only the sends the CLI has not yet finished (`command_lifecycle`). Past the bound, the
 * stream deltas of a message whose whole `assistant` frame is in go first. What the CLI is set to outlives every rest
 * (`cli-settings.ts`).
 */

import type { HeldState } from "../../../adapter-kit/holder/orphan-policy";
import { isRecord } from "../../../adapter-kit/holder/protocol";
import { type BufferedLine, MAX_REPLAY_BYTES, ReplayBuffer } from "../../../adapter-kit/holder/replay-buffer";
import { CliSettings } from "./cli-settings";
import type { HeldSettings, HolderSpec } from "./records";

/** `delta`: a stream event of the message `key`, repeated once its `assistant` frame arrives. `send`: a bridge's prompt. */
type Kind = "line" | "delta" | "send";

type Logged = BufferedLine<Kind>;

const FINISHED_SENDS: ReadonlySet<unknown> = new Set(["completed", "cancelled"]);

export class ReplayLog {
	private readonly buffer: ReplayBuffer<Kind>;
	private readonly cli: CliSettings;
	private turning = false;
	private startedAt: number | undefined;
	private streaming = "";
	private endedMessages = new Set<string>();
	private finishedSends = new Set<string>();
	private sends: string[] = [];
	private session: string;

	constructor(
		now: () => number,
		launched: Pick<HolderSpec, "sessionId" | "settings">,
		maxBytes = MAX_REPLAY_BYTES,
		private readonly wallNow: () => number = Date.now,
	) {
		this.buffer = new ReplayBuffer(now, (line) => line.kind === "delta" && this.endedMessages.has(line.key), maxBytes);
		this.session = launched.sessionId;
		this.cli = new CliSettings(launched.settings);
	}

	/** The session the CLI holds now: `/clear` goes on under the id its next `system/init` names. */
	get sessionId(): string {
		return this.session;
	}

	/** One line the CLI wrote on stdout. */
	take(text: string): void {
		const record = parsed(text);
		if (record === undefined) return;
		switch (record.type) {
			case "control_response":
				this.cli.answered(record);
				return;
			case "keep_alive":
				return;
			case "control_cancel_request":
				this.buffer.resolve(String(record.request_id));
				return;
			case "control_request":
				this.buffer.add({ text, kind: "ask", key: String(record.request_id), ask: ASK, dropped: false });
				return;
			case "system":
				this.system(text, record);
				return;
			default:
				this.buffer.add(this.classify(text, record));
		}
	}

	/** One whole line a bridge sent the CLI: its prompts are kept, its answers resolve their asks. */
	sent(text: string): void {
		const record = parsed(text);
		if (record?.type === "user" && typeof record.uuid === "string") {
			this.sends.push(record.uuid);
			this.buffer.add({ text, kind: "send", key: record.uuid, dropped: false });
		} else if (record?.type === "control_response" && isRecord(record.response)) {
			this.buffer.resolve(String(record.response.request_id));
		} else if (record?.type === "control_request") {
			this.cli.sent(record);
		}
	}

	replay(): { readonly lines: readonly string[]; readonly truncated: boolean; readonly runStartedAt?: number } {
		const { startedAt } = this;
		return {
			lines: this.buffer.replay(),
			truncated: this.buffer.truncated,
			...(startedAt !== undefined && { runStartedAt: startedAt }),
		};
	}

	get settings(): HeldSettings {
		return this.cli.settings;
	}

	state(): HeldState {
		return { running: this.turning, asking: this.buffer.asking() };
	}

	/** A turn is under way: the CLI's state is `running` or `requires_action`. */
	get running(): boolean {
		return this.turning;
	}

	/** The send the run under way began with, when one did. */
	runPrompt(): string | undefined {
		return this.turning ? this.sends.find((uuid) => !this.finishedSends.has(uuid)) : undefined;
	}

	private system(text: string, record: Readonly<Record<string, unknown>>): void {
		if (record.subtype === "init" && typeof record.session_id === "string") this.session = record.session_id;
		this.cli.reported(record);
		this.buffer.add(structure(text));
		if (record.subtype !== "session_state_changed") return;
		this.turning = record.state !== "idle";
		if (this.turning) this.startedAt ??= this.wallNow();
		else this.restart();
	}

	private classify(text: string, record: Readonly<Record<string, unknown>>): Logged {
		if (record.type === "stream_event") {
			const event = isRecord(record.event) ? record.event : {};
			if (event.type === "message_start" && isRecord(event.message)) this.streaming = String(event.message.id);
			return { text, kind: "delta", key: this.streaming, dropped: false };
		}
		if (record.type === "assistant" && isRecord(record.message)) this.endedMessages.add(String(record.message.id));
		if (record.type === "command_lifecycle" && FINISHED_SENDS.has(record.state)) {
			this.finishedSends.add(String(record.command_uuid));
		}
		return structure(text);
	}

	private restart(): void {
		this.buffer.restart((line) => line.kind === "send" && !this.finishedSends.has(line.key));
		this.sends = this.sends.filter((uuid) => !this.finishedSends.has(uuid));
		this.endedMessages = new Set();
		this.finishedSends = new Set();
		this.streaming = "";
		this.startedAt = undefined;
	}
}

/** Every ask the CLI sends is its run's: it comes to rest only once each is answered or withdrawn. */
const ASK = { expiresAt: undefined, runBound: true } as const;

function parsed(text: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) && typeof value.type === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

function structure(text: string): Logged {
	return { text, kind: "line", key: "", dropped: false };
}
