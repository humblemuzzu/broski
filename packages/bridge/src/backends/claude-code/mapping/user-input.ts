/**
 * `user` frames: tool results (`tool_finished`), and prompts this host did not send (`user_message`): someone else's,
 * or this bridge's own replayed by the holder of a CLI an earlier bridge started (D32).
 */

import type { SDKUserMessage, SDKUserMessageReplay } from "@anthropic-ai/claude-agent-sdk";
import { type AttachmentRef, MAX_LIST_ITEMS, MAX_TEXT_CHARS } from "../../../contract";
import { clip } from "../bounds";
import { userItemId } from "../ids";
import type { MappedEvent } from "../ports/mapping";
import { fileChangesOf } from "./file-changes";
import { harnessText } from "./harness-text";
import { extractUserImagePaths, stripImagePlaceholders } from "./image-paths";
import { imageRefsOf } from "./images";
import { refusedToolUseIds } from "./result-meta";
import { fanOut, placementOf } from "./routing";
import type { MapperState } from "./state";
import { endTool } from "./tool-calls";
import { toolResultOf } from "./tool-results";
import { wireId, wireToolCallId } from "./wire-id";

type UserFrame = SDKUserMessage;
type Blocks = Exclude<UserFrame["message"]["content"], string>;
type ToolResultBlock = Extract<Blocks[number], { type: "tool_result" }>;

function toolResults(content: UserFrame["message"]["content"]): { block: ToolResultBlock; index: number }[] {
	if (typeof content === "string") return [];
	return content.flatMap((block, index) => (block.type === "tool_result" ? [{ block, index }] : []));
}

function textOf(content: UserFrame["message"]["content"]): string {
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function toolResultEvents(
	state: MapperState,
	frame: UserFrame,
	results: ReturnType<typeof toolResults>,
): MappedEvent[] {
	const structured = results.length === 1 ? frame.tool_use_result : undefined;
	const refused = refusedToolUseIds(frame);
	return results.flatMap(({ block, index }) => {
		const id = wireToolCallId(block.tool_use_id);
		const open = id === undefined ? undefined : state.openTools.get(id);
		if (id === undefined || open === undefined) return [];
		const mapped = toolResultOf(block, structured, { entryUuid: frame.uuid ?? "", blockIndex: index }, open.name);
		const deniedHere = state.denied.has(id) || refused.has(block.tool_use_id);
		const outcome = mapped.outcome === "failed" && deniedHere ? "denied" : mapped.outcome;
		const changes =
			mapped.outcome === "completed" && mapped.result.fileChanges.length === 0
				? fileChangesOf(open.name, open.input, structured)
				: mapped.result.fileChanges;
		return endTool(state, id, outcome, {
			...mapped.result,
			fileChanges: changes,
		});
	});
}

/**
 * A prompt the host did not send: someone else's turn in this session. The CLI's own text is not a prompt; what it
 * reports there live (a task's end, a slash command's output) its system frames carry too, and those are what show.
 */
function promptEvents(state: MapperState, frame: UserFrame): MappedEvent[] {
	const placement = placementOf(state, {
		agentId: frame.agent_id,
		parentToolUseId: frame.parent_tool_use_id,
	});
	const uuid = wireId(frame.uuid);
	if (uuid === undefined || placement.streams.length === 0 || state.ownSends.has(uuid)) return [];
	if (frame.isSynthetic === true || (frame.origin !== undefined && frame.origin.kind !== "human")) return [];
	const said = harnessText(textOf(frame.message.content));
	if (said.kind !== "prompt" && said.kind !== "context") return [];
	const refs = imageRefsOf(frame.message.content, uuid);
	const rawText = said.kind === "prompt" ? said.text : "";
	const text = refs.length > 0 ? stripImagePlaceholders(rawText) : rawText;
	const attachments: AttachmentRef[] =
		refs.length > 0 ? refs : extractUserImagePaths(text, state.seed.paths).slice(0, MAX_LIST_ITEMS);
	if (text.trim() === "" && attachments.length === 0) return [];
	const streams =
		frame.agent_id === undefined ? placement.streams : placement.streams.filter((stream) => stream === placement.own);
	return fanOut(streams, () => ({
		type: "user_message",
		messageId: userItemId(uuid),
		text: clip(text, MAX_TEXT_CHARS),
		attachments,
		...(state.seed.ownedPrompt(uuid) && { clientRequestId: uuid }),
	}));
}

/** A replay (`isReplay`) echoes a send or a local command's output; the host owns its sends, so it shows nothing. */
export function userEvents(state: MapperState, frame: SDKUserMessage | SDKUserMessageReplay): MappedEvent[] {
	if ("isReplay" in frame) return [];
	const results = toolResults(frame.message.content);
	return results.length > 0 ? toolResultEvents(state, frame, results) : promptEvents(state, frame);
}
