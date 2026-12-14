/**
 * A command the person ran in Pi's terminal with `!` or `!!`, read back from the `bashExecution` message Pi recorded,
 * as the contract's `bash` tool call.
 */

import { boundedJson } from "../../../adapter-kit/bounded-json";
import {
	type JsonValue,
	MAX_TEXT_CHARS,
	type ToolOutcome,
	type ToolResult,
	type TranscriptItem,
} from "../../../contract";
import { clipStart } from "../bounds";
import { entryItemId, storedToolCallId } from "../ids";
import { phoneText } from "../phone-text";

/** The parts of Pi's `BashExecutionMessage` (pi-coding-agent 1.10.0 `dist/core/messages.d.ts:16-29`) a card shows. */
export interface BashRecord {
	readonly command: string;
	readonly output: string;
	readonly exitCode: number | undefined;
	readonly cancelled: boolean;
	readonly truncated: boolean;
	readonly fullOutputPath?: string;
	/** Why the truncated output could not be saved (1.6.1+). */
	readonly fullOutputError?: string;
	readonly excludeFromContext?: boolean;
}

const BASH_TOOL_NAME = "bash";

function bashInput(command: string, excludeFromContext: boolean | undefined): JsonValue {
	return boundedJson({ command, ...(excludeFromContext === true && { excludeFromContext: true }) });
}

/** Cancelled is `aborted`; an exit code other than 0 is `failed`, with the output kept as output. */
function bashOutcome(record: Pick<BashRecord, "cancelled" | "exitCode">): ToolOutcome {
	if (record.cancelled) return "aborted";
	return typeof record.exitCode === "number" && record.exitCode !== 0 ? "failed" : "completed";
}

/** Pi's own words for it (pi-coding-agent 1.10.0 `dist/core/messages.js:40-46`, `bashTruncationNote`). */
function truncationNote(record: BashRecord): string {
	if (record.fullOutputPath) return `Output truncated. Full output: ${record.fullOutputPath}`;
	if (record.fullOutputError) return `Output truncated. Could not save the full output: ${record.fullOutputError}`;
	return "Output truncated";
}

function bashResult(record: BashRecord): ToolResult {
	const lines = [record.output];
	if (record.truncated) lines.push(`[${truncationNote(record)}]`);
	const text = phoneText(lines.join("\n"));
	const failed = bashOutcome(record) === "failed";
	return {
		content: text === "" ? [] : [{ kind: "text", text: clipStart(text, MAX_TEXT_CHARS) }],
		fileChanges: [],
		...(failed && { error: `Command exited with code ${record.exitCode}` }),
		...(typeof record.exitCode === "number" && Number.isInteger(record.exitCode) && { exitCode: record.exitCode }),
	};
}

export function bashItems(entryId: string, record: BashRecord, stamp: { at?: number }): TranscriptItem[] {
	const toolCallId = storedToolCallId(entryId, 0);
	return [
		{
			kind: "tool_call",
			id: entryItemId(entryId, 0),
			...stamp,
			toolCallId,
			name: BASH_TOOL_NAME,
			input: bashInput(record.command, record.excludeFromContext),
		},
		{
			kind: "tool_result",
			id: entryItemId(entryId, 1),
			...stamp,
			toolCallId,
			outcome: bashOutcome(record),
			result: bashResult(record),
		},
	];
}
