/**
 * The holder's record of what `pi` said since the session was last at rest, for a bridge that takes the session over:
 * replayed through its ordinary event path, it rebuilds the run under way, the asks still open and the extensions'
 * statuses (pi-coding-agent 1.10.0 `docs/json.md`, `docs/rpc-extension-ui.md`). Command responses answer only the bridge
 * that sent them and are not kept. At rest (`agent_settled`, with no compaction or retry open) the record starts over
 * with only the asks nobody answered that have not timed out, and the last status per key. A permission ask and the
 * questions of `broski_ask` (which say `"run":true`) are bound to their run's signal, so Pi dropped them without a word
 * when the run ended (`dist/modes/rpc/rpc-mode.js:52-84`): they go then too. Another extension's questions may outlive
 * any run.
 */

import type { HeldState } from "../../../adapter-kit/holder/orphan-policy";
import { isRecord } from "../../../adapter-kit/holder/protocol";
import { type BufferedLine, expired, MAX_REPLAY_BYTES, ReplayBuffer } from "../../../adapter-kit/holder/replay-buffer";

const DIALOGS: ReadonlySet<unknown> = new Set(["select", "confirm", "input", "editor"]);
const PERMISSION_PREFIX = "broski-permission:";
const QUESTIONS_PREFIX = "broski-questions:";

/** `delta` and `tool_update` lines may go once their message or call has ended: its end line carries all of it. */
type Kind = "structure" | "delta" | "tool_update" | "transient";

type Logged = BufferedLine<Kind>;

export class ReplayLog {
	private readonly buffer: ReplayBuffer<Kind>;
	private agentActive = false;
	private compacting = false;
	private retrying = false;
	private startedAt: number | undefined;
	private messageSeq = 0;
	private endedMessages = new Set<string>();
	private endedTools = new Set<string>();
	private latestUpdate = new Map<string, Logged>();
	private statuses = new Map<string, Logged>();

	constructor(
		private readonly now: () => number,
		maxBytes = MAX_REPLAY_BYTES,
		private readonly wallNow: () => number = Date.now,
	) {
		this.buffer = new ReplayBuffer(now, (line) => this.repeated(line), maxBytes);
	}

	/** One line `pi` wrote on stdout. */
	take(text: string): void {
		const record = parsed(text);
		const type = record?.type;
		if (type === "response") return;
		this.follow(type);
		this.buffer.add(record === undefined ? transient(text) : this.classify(text, record));
		if (type === "agent_settled" || type === "compaction_end" || type === "auto_retry_end") this.resetIfAtRest();
	}

	/** One whole line a bridge sent `pi`: an answer to a dialog takes it out. */
	sent(text: string): void {
		if (!text.includes('"extension_ui_response"')) return;
		const id = parsed(text)?.id;
		if (typeof id === "string") this.resolved(id);
	}

	/** The bridge answered the ask `id`. */
	resolved(id: string): void {
		this.buffer.resolve(id);
	}

	/** What a bridge taking over reads first; an ask's `timeout` is what is left of it. */
	replay(): { readonly lines: readonly string[]; readonly truncated: boolean; readonly runStartedAt?: number } {
		return {
			lines: this.buffer.replay(withTimeout),
			truncated: this.buffer.truncated,
			...(this.startedAt !== undefined && { runStartedAt: this.startedAt }),
		};
	}

	/** The dialogs still waiting for an answer. */
	openAsks(): string[] {
		return this.buffer.openAsks();
	}

	state(): HeldState {
		return { running: this.agentActive || this.compacting || this.retrying, asking: this.buffer.asking() };
	}

	private follow(type: unknown): void {
		if (type === "agent_start") {
			this.agentActive = true;
			this.startedAt ??= this.wallNow();
		} else if (type === "agent_settled") this.agentActive = false;
		else if (type === "compaction_start") {
			this.compacting = true;
			this.startedAt ??= this.wallNow();
		} else if (type === "compaction_end") this.compacting = false;
		else if (type === "auto_retry_start") this.retrying = true;
		else if (type === "auto_retry_end") this.retrying = false;
	}

	private classify(text: string, record: Readonly<Record<string, unknown>>): Logged {
		switch (record.type) {
			case "message_start":
				this.messageSeq += 1;
				return structure(text);
			case "message_update":
				return { text, kind: "delta", key: String(this.messageSeq), dropped: false };
			case "message_end":
				this.endedMessages.add(String(this.messageSeq));
				return structure(text);
			case "tool_execution_update":
				return this.toolUpdate(text, String(record.toolCallId));
			case "tool_execution_end":
				this.endedTools.add(String(record.toolCallId));
				return structure(text);
			case "agent_end":
				return transient(text);
			case "extension_ui_request":
				return this.uiRequest(text, record);
			default:
				return structure(text);
		}
	}

	private toolUpdate(text: string, toolCallId: string): Logged {
		const logged: Logged = { text, kind: "tool_update", key: toolCallId, dropped: false };
		this.latestUpdate.set(toolCallId, logged);
		return logged;
	}

	private uiRequest(text: string, record: Readonly<Record<string, unknown>>): Logged {
		const { method, id, title, timeout, statusKey } = record;
		if (method === "setStatus") {
			const key = String(statusKey);
			const before = this.statuses.get(key);
			if (before !== undefined) this.buffer.drop(before);
			const logged: Logged = { text, kind: "status", key, dropped: false };
			this.statuses.set(key, logged);
			return logged;
		}
		if (!DIALOGS.has(method) || typeof id !== "string") return transient(text);
		const expiresAt = typeof timeout === "number" && timeout > 0 ? this.now() + timeout : undefined;
		const runBound = typeof title === "string" && isRunBound(title);
		return { text, kind: "ask", key: id, ask: { expiresAt, runBound }, dropped: false };
	}

	private repeated(line: Logged): boolean {
		switch (line.kind) {
			case "delta":
				return this.endedMessages.has(line.key);
			case "tool_update":
				return this.endedTools.has(line.key) || this.latestUpdate.get(line.key) !== line;
			case "transient":
				return true;
			default:
				return false;
		}
	}

	private resetIfAtRest(): void {
		if (this.agentActive || this.compacting || this.retrying) return;
		this.buffer.restart((line, now) => {
			const ask = line.ask;
			return line.kind === "status" || (ask !== undefined && !ask.runBound && !expired(line, now));
		});
		this.startedAt = undefined;
		this.endedMessages = new Set();
		this.endedTools = new Set();
		this.latestUpdate = new Map();
	}
}

function parsed(text: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) && typeof value.type === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

function isRunBound(title: string): boolean {
	if (title.startsWith(PERMISSION_PREFIX)) return true;
	if (!title.startsWith(QUESTIONS_PREFIX)) return false;
	try {
		const payload: unknown = JSON.parse(title.slice(QUESTIONS_PREFIX.length));
		return isRecord(payload) && payload.run === true;
	} catch {
		return false;
	}
}

function structure(text: string): Logged {
	return { text, kind: "structure", key: "", dropped: false };
}

function transient(text: string): Logged {
	return { text, kind: "transient", key: "", dropped: false };
}

function withTimeout(text: string, remainingMs: number): string {
	const record = parsed(text);
	return record === undefined ? text : JSON.stringify({ ...record, timeout: Math.ceil(remainingMs) });
}
