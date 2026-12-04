/**
 * The phone's compaction: `/compact` and the instructions, a turn agy runs as a prompt, shown as a compaction rather
 * than a run. It shows no block or tool: what agy writes while it compacts becomes the command's output, and its
 * thinking and any tool call it makes are not shown.
 */

import { phoneText } from "../../../adapter-kit/phone-text";
import { type AgentEvent, type CompactionOutcome, MAX_TEXT_CHARS } from "../../../contract";
import type { PromptResult as PromptAnswer } from "../acp/frames";
import type { RpcResult } from "../acp/rpc";
import { compactionEnded } from "./outcomes";

const COMMAND_STATUS = { completed: "completed", failed: "failed", aborted: "stopped" } as const;

export interface Compaction {
	readonly kind: "compaction";
	readonly tokensBefore: number | undefined;
	text: string;
	aborting: boolean;
}

export function compactionOf(contextTokens: number | undefined): Compaction {
	return { kind: "compaction", tokensBefore: contextTokens, text: "", aborting: false };
}

export function compactionPrompt(instructions: string | undefined): readonly object[] {
	const words = instructions?.trim() ?? "";
	return [{ type: "text", text: words === "" ? "/compact" : `/compact ${words}` }];
}

export function compactionWrote(turn: Compaction, text: string): void {
	if (turn.text.length < MAX_TEXT_CHARS) turn.text += text;
}

/** How agy's answer to the `/compact` prompt ended it, with the context fill it began from. */
export function compactionOutcome(turn: Compaction, result: RpcResult<PromptAnswer>): CompactionOutcome {
	const outcome = compactionEnded(result, turn.aborting);
	const before = turn.tokensBefore;
	return outcome.kind === "completed" && before !== undefined ? { ...outcome, tokensBefore: before } : outcome;
}

/** `compaction_finished`, then what agy wrote meanwhile as the `/compact` command's activity. */
export function compactionFinished(turn: Compaction, outcome: CompactionOutcome): AgentEvent[] {
	const text = phoneText(turn.text.trim());
	const finished: AgentEvent = { type: "compaction_finished", outcome };
	if (text === "") return [finished];
	return [
		finished,
		{
			type: "activity",
			activityId: crypto.randomUUID(),
			activity: {
				kind: "command",
				title: "/compact",
				status: COMMAND_STATUS[outcome.kind],
				body: { format: "markdown", text },
			},
		},
	];
}
