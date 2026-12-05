import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { tokens, type UsageCall } from "../core/call";
import { parseMs, safeNum } from "../types";
import type { SourceSink } from "./sink";

/** gemini-cli's `~/.gemini/tmp/<project>/chats/*.json`, one file per session, rewritten whole as it grows. */
export function parseGeminiSessionFile(sink: SourceSink): void {
	let raw: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(sink.path, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object") return;
		raw = parsed as Record<string, unknown>;
	} catch {
		return;
	}
	const sessionId = (typeof raw.sessionId === "string" && raw.sessionId) || basename(sink.path, ".json");
	const cwd = typeof raw.projectRoot === "string" ? raw.projectRoot : "";
	const messages = Array.isArray(raw.messages) ? raw.messages : [];
	messages.forEach((item, i) => {
		if (!item || typeof item !== "object") return;
		const msg = item as Record<string, unknown>;
		if (msg.type !== "gemini" && msg.role !== "model" && msg.role !== "assistant") return;
		const t = msg.tokens as Record<string, unknown> | undefined;
		if (!t) return;
		const ms = parseMs(msg.timestamp ?? raw.startTime ?? raw.lastUpdated);
		if (!Number.isFinite(ms)) return;
		// Gemini's prompt count includes the cached share; tool-use prompt and thought tokens are counted apart.
		const rawInput = safeNum(t.input);
		const cacheRead = Math.min(rawInput, safeNum(t.cached));
		const input = rawInput - cacheRead + safeNum(t.tool);
		const thoughts = safeNum(t.thoughts);
		const output = safeNum(t.output) + thoughts;
		if (input + cacheRead + output === 0) return;
		const call: UsageCall = {
			key: `${sessionId}:${typeof msg.id === "string" && msg.id ? msg.id : String(i)}`,
			ms,
			provider: "google",
			model: typeof msg.model === "string" ? msg.model : "gemini-2.5-pro",
			tokens: tokens(input, cacheRead, 0, 0, output, thoughts),
			kind: "main",
			webSearches: 0,
			speed: "standard",
			geo: "global",
			storedUsd: undefined,
			trustStored: false,
			effort: undefined,
			error: false,
			aborted: false,
			durationMs: 0,
			agent: undefined,
		};
		sink.turn({ harness: "gemini", call, sessionKey: `gemini:${sessionId}`, sessionId, cwd, afterCompaction: false });
	});
}
