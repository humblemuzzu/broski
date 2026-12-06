/**
 * A terminal's tool events on the session's `ToolFlow`. A top-level call ends at its `toolResult` message when its
 * result holds an image, since only that message's timestamp names the image (`ts:<timestamp>:<index>`), and at its
 * `tool_end` otherwise; a nested call has no message and ends at its `tool_end`.
 */

import type { ImageRef } from "../../../contract";
import type { ToolFlow } from "../live/tool-flow";
import type { EndedMessage, TerminalEvent } from "./protocol";

interface EndedCall {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly result: Extract<TerminalEvent, { e: "tool_end" }>["result"];
	readonly isError: boolean;
}

function toolFields(event: Extract<TerminalEvent, { e: "tool_start" | "tool_update" }>) {
	return {
		toolCallId: event.toolCallId,
		toolName: event.toolName,
		args: event.args,
		...(event.parentToolCallId !== undefined && { parentToolCallId: event.parentToolCallId }),
	};
}

export class TerminalTools {
	/** Top-level calls with an image in their result, waiting for their message. */
	private readonly waiting = new Map<string, EndedCall>();

	constructor(private readonly flow: ToolFlow) {}

	started(event: Extract<TerminalEvent, { e: "tool_start" }>): void {
		this.flow.executionStarted(toolFields(event));
	}

	updated(event: Extract<TerminalEvent, { e: "tool_update" }>): void {
		this.flow.executionUpdated({ ...toolFields(event), partialResult: event.partialResult });
	}

	ended(event: Extract<TerminalEvent, { e: "tool_end" }>): void {
		const ended = {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			result: event.result,
			isError: event.isError,
			...(event.parentToolCallId !== undefined && { parentToolCallId: event.parentToolCallId }),
		};
		this.flow.executionEnded(ended);
		if (event.parentToolCallId !== undefined) return;
		const hasImage = (event.result.content ?? []).some((block) => block.type === "image");
		if (hasImage) this.waiting.set(event.toolCallId, ended);
		else this.flow.finishedWithoutEntry(ended);
	}

	resulted(message: Extract<EndedMessage, { role: "toolResult" }>): void {
		this.waiting.delete(message.toolCallId);
		const timestamp = message.timestamp;
		const content = message.result.content ?? [];
		this.flow.finishedWithRefs(
			{
				toolCallId: message.toolCallId,
				toolName: message.toolName,
				result: message.result,
				isError: message.isError,
			},
			(index): ImageRef | undefined => {
				const block = content[index];
				if (block?.type !== "image" || timestamp === undefined) return undefined;
				return { kind: "image_ref", id: `ts:${timestamp}:${index}`, mimeType: block.mimeType };
			},
		);
	}

	/** The calls whose message did not come before the next response or the run's end, finished as they ended. */
	flush(): void {
		for (const ended of this.waiting.values()) this.flow.finishedWithoutEntry(ended);
		this.waiting.clear();
	}
}
