// The few fields of Pi's events the link sends, cut to size.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const MAX_TEXT = 256 * 1024;
const MAX_LEAF = 64 * 1024;

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Frame = { [key: string]: Json };

export function clip(text: string, max: number): string {
	return text.length > max ? text.slice(0, max) : text;
}

export function compact(value: unknown, depth = 0): Json {
	if (typeof value === "string") return clip(value, MAX_LEAF);
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value === "boolean" || value === null) return value;
	if (typeof value !== "object" || depth >= 6) return null;
	if (Array.isArray(value)) return value.slice(0, 200).map((item) => compact(item, depth + 1));
	const out: { [key: string]: Json } = Object.create(null);
	let kept = 0;
	for (const [key, item] of Object.entries(value)) {
		if (kept++ >= 100) break;
		if (item !== undefined) out[key] = compact(item, depth + 1);
	}
	return out;
}

export function read(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return clip(content, MAX_TEXT);
	if (!Array.isArray(content)) return "";
	const parts = content.flatMap((block) => (read(block, "type") === "text" ? [String(read(block, "text") ?? "")] : []));
	return clip(parts.join("\n"), MAX_TEXT);
}

export function toolResult(result: unknown): Frame {
	const content = read(result, "content");
	const blocks: Json[] = Array.isArray(content)
		? content.slice(0, 100).flatMap((block): Json[] => {
				if (read(block, "type") === "text")
					return [{ type: "text", text: clip(String(read(block, "text") ?? ""), MAX_LEAF) }];
				if (read(block, "type") === "image")
					return [{ type: "image", mimeType: String(read(block, "mimeType") ?? "image"), data: "" }];
				return [];
			})
		: [];
	const details = read(result, "details");
	return { content: blocks, ...(details !== undefined && { details: compact(details) }) };
}

function imageSlots(content: unknown): Json[] {
	if (!Array.isArray(content)) return [];
	const slots: Json[] = [];
	content.slice(0, 100).forEach((block, index) => {
		if (read(block, "type") === "image") {
			slots.push({ index, mimeType: clip(String(read(block, "mimeType") ?? "image/png"), 1_024) });
		}
	});
	return slots;
}

export function endedMessage(message: unknown): Frame {
	switch (read(message, "role")) {
		case "user":
			return userMessage(message);
		case "toolResult":
			return toolResultMessage(message);
		case "custom":
			return customMessage(message);
		case "assistant":
			return assistantMessage(message);
		default:
			return { role: "other" };
	}
}

function timestampOf(message: unknown): Frame {
	const timestamp = read(message, "timestamp");
	return typeof timestamp === "number" && Number.isFinite(timestamp) ? { timestamp } : {};
}

function userMessage(message: unknown): Frame {
	const content = read(message, "content");
	const images = imageSlots(content);
	return { role: "user", text: textOf(content), ...timestampOf(message), ...(images.length > 0 && { images }) };
}

function toolResultMessage(message: unknown): Frame {
	return {
		role: "toolResult",
		toolCallId: clip(String(read(message, "toolCallId") ?? ""), 256),
		toolName: clip(String(read(message, "toolName") ?? ""), 1_024),
		isError: read(message, "isError") === true,
		...timestampOf(message),
		result: toolResult(message),
	};
}

function customMessage(message: unknown): Frame {
	const details = read(message, "details");
	return {
		role: "custom",
		customType: clip(String(read(message, "customType") ?? ""), 1_024),
		display: read(message, "display") === true,
		text: textOf(read(message, "content")),
		...(details !== undefined && { details: compact(details) }),
	};
}

function assistantMessage(message: unknown): Frame {
	const content = read(message, "content");
	const blocks = (Array.isArray(content) ? content : []).flatMap((block): Json[] => {
		const type = read(block, "type");
		if (type === "text") return [{ type, text: clip(String(read(block, "text") ?? ""), MAX_TEXT) }];
		if (type === "thinking") return [{ type, thinking: clip(String(read(block, "thinking") ?? ""), MAX_TEXT) }];
		if (type !== "toolCall") return [];
		return [
			{
				type,
				id: String(read(block, "id")),
				name: String(read(block, "name") ?? ""),
				arguments: compact(read(block, "arguments")),
			},
		];
	});
	const errorMessage = read(message, "errorMessage");
	return {
		role: "assistant",
		content: blocks,
		stopReason: String(read(message, "stopReason") ?? "stop"),
		provider: String(read(message, "provider") ?? "unknown"),
		...(typeof errorMessage === "string" && { errorMessage: clip(errorMessage, MAX_TEXT) }),
	};
}

/**
 * The session's leaf, and the file's last entry: a `/tree` move without a summary changes only the leaf, and writes
 * nothing (pi-coding-agent 1.10.0 `dist/core/session-manager.js:1202-1215`).
 */
export function branchOf(manager: Pick<ExtensionContext["sessionManager"], "getLeafId" | "getEntries">): Frame {
	return { leafId: manager.getLeafId(), lastEntryId: manager.getEntries().at(-1)?.id ?? null };
}
