/**
 * agy's own log of a conversation's steps: `brain/<id>/.system_generated/logs/transcript_full.jsonl` in its app data
 * folder, one `{step_index, type, source, status, created_at, content?, thinking?, tool_calls?: [{name, args}], error?}`
 * per step (agy 1.5.25, README §4). agy's `session/load` replays nothing of a conversation it keeps in a `.pb`, so such
 * a conversation's history is read from here: the person's words (`USER_INPUT`, inside its `<USER_REQUEST>`), each
 * answer's thinking, text and tool calls (`PLANNER_RESPONSE`), and each call's result (`GENERIC`: one per call of the
 * answer before it, in order). agy's own messages and checkpoints are left out. Ids are positions, as a replay's are,
 * and each item carries its step's time.
 */

import { join } from "node:path";
import { z } from "zod";
import { phoneText } from "../../../adapter-kit/phone-text";
import type { TranscriptItem } from "../../../contract";
import { type ToolState, toolEnd, toolLook, toolState } from "../mapping/tools";
import { fileTail, isFileId, parsed } from "./disk";

/** The newest steps are read, so a long conversation costs no more than this. */
const MAX_LOG_BYTES = 32 * 1024 * 1024;

const Step = z.object({
	step_index: z.number().int().nonnegative(),
	type: z.string(),
	status: z.string(),
	created_at: z.string(),
	content: z.string().optional(),
	thinking: z.string().optional(),
	tool_calls: z.array(z.object({ name: z.string(), args: z.unknown().optional() })).optional(),
	error: z.unknown().optional(),
});
type Step = z.infer<typeof Step>;

/** A conversation's history from agy's step log, its items dated `at` where a step's time does not read. */
export type StepLog = (sessionId: string, at: number) => TranscriptItem[];

export function stepLog(appDataDir: string): StepLog {
	return (sessionId, at) => {
		if (!isFileId(sessionId)) return [];
		const path = join(appDataDir, "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
		return stepItems(sessionId, fileTail(path, MAX_LOG_BYTES), at);
	};
}

export function stepItems(sessionId: string, log: string, at: number): TranscriptItem[] {
	const items = new StepItems(sessionId, at);
	for (const line of log.split("\n")) if (line.trim() !== "") items.add(line);
	return items.done();
}

const ENDED: Readonly<Record<string, "completed" | "failed">> = {
	DONE: "completed",
	ERROR: "failed",
	CANCELED: "failed",
	INVALID: "failed",
};

class StepItems {
	private readonly items: TranscriptItem[] = [];
	/** The calls of the last answer still waiting for their results, oldest first. */
	private calls: ToolState[] = [];
	private faults = 0;

	constructor(
		private readonly sessionId: string,
		private readonly at: number,
	) {}

	add(line: string): void {
		const read = Step.safeParse(parsed(line));
		if (!read.success) {
			this.faults += 1;
			return;
		}
		const step = read.data;
		const at = timeOf(step.created_at) ?? this.at;
		if (step.type === "USER_INPUT") this.request(step, at);
		else if (step.type === "PLANNER_RESPONSE") this.answer(step, at);
		else if (step.type === "GENERIC") this.result(step, at);
		else if (step.type === "ERROR_MESSAGE" && step.content !== undefined) {
			this.items.push({ kind: "notice", id: this.id(), at, level: "warning", text: phoneText(step.content) });
		}
	}

	done(): TranscriptItem[] {
		if (this.faults === 0) return this.items;
		const what = this.faults === 1 ? "1 step of agy's log was" : `${this.faults} steps of agy's log were`;
		const text = `${what} not readable.`;
		return [...this.items, { kind: "notice", id: this.id(), at: this.at, level: "warning", text }];
	}

	private request(step: Step, at: number): void {
		this.calls = [];
		const text = phoneText(requestOf(step.content ?? ""));
		this.items.push({ kind: "user_message", id: this.id(), at, text, attachments: [] });
	}

	private answer(step: Step, at: number): void {
		this.calls = [];
		if (step.thinking) this.block("thinking", step.thinking, at);
		if (step.content) this.block("text", step.content, at);
		for (const [index, call] of (step.tool_calls ?? []).entries()) {
			const state: ToolState = {
				toolCallId: `step-${step.step_index}-${index}`,
				name: call.name,
				title: call.name,
				content: [],
				locations: [],
				...(call.args !== undefined && { rawInput: call.args }),
			};
			this.calls.push(state);
			this.items.push({ kind: "tool_call", id: this.id(), at, toolCallId: state.toolCallId, ...toolLook(state) });
		}
	}

	private result(step: Step, at: number): void {
		const call = this.calls.shift();
		const status = ENDED[step.status];
		if (call === undefined || status === undefined) return;
		const said = withoutTimes(step.content ?? "");
		const text = status === "failed" && typeof step.error === "string" ? step.error : said;
		const ended = toolState({ toolCallId: call.toolCallId, status, content: [textContent(text)] }, call);
		const end = toolEnd(ended);
		if (end === undefined) return;
		this.items.push({ kind: "tool_result", id: this.id(), at, toolCallId: call.toolCallId, ...end });
	}

	private block(block: "text" | "thinking", text: string, at: number): void {
		const messageId = `message-${this.items.length}`;
		this.items.push({ kind: "block", id: this.id(), at, messageId, block, text: phoneText(text) });
	}

	/** The next item's: its position, as a replay's ids are. */
	private id(): string {
		return `${this.sessionId}:${this.items.length}`;
	}
}

function textContent(text: string) {
	return { type: "content" as const, content: { type: "text", text } };
}

/** The person's words: agy wraps them in `<USER_REQUEST>` beside metadata of its own. */
function requestOf(content: string): string {
	const request = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
	return (request?.[1] ?? content).trim();
}

/** A result without the `Created At:` and `Completed At:` lines agy starts it with. */
function withoutTimes(content: string): string {
	return content.replace(/^(?:(?:Created|Completed) At: [^\n]*\n?)+/, "");
}

function timeOf(iso: string): number | undefined {
	const at = Date.parse(iso);
	return Number.isFinite(at) && at > 0 ? at : undefined;
}
