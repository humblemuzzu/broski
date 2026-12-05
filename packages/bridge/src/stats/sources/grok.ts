import { basename, dirname } from "node:path";
import { tokens, type UsageCall } from "../core/call";
import { parseMs, safeNum } from "../types";
import type { SourceSink } from "./sink";

export function parseGrokLine(buf: Buffer, sink: SourceSink): void {
	if (!buf.includes("turn_completed")) return;
	let entry: Record<string, unknown>;
	try {
		const raw = JSON.parse(buf.toString("utf8")) as unknown;
		if (!raw || typeof raw !== "object") return;
		entry = raw as Record<string, unknown>;
	} catch {
		return;
	}
	const params = entry.params as Record<string, unknown> | undefined;
	const update = params?.update as Record<string, unknown> | undefined;
	if (update?.sessionUpdate !== "turn_completed") return;
	const meta = params?._meta as Record<string, unknown> | undefined;
	const ms = parseMs(meta?.agentTimestampMs ?? entry.timestamp);
	if (!Number.isFinite(ms)) return;
	const sessionId = (typeof params?.sessionId === "string" && params.sessionId) || basename(dirname(sink.path));
	const promptId = typeof update.promptId === "string" ? update.promptId : "";
	const usage = update.usage as Record<string, unknown> | undefined;
	if (!usage) return;
	const modelUsage = usage.modelUsage as Record<string, Record<string, unknown>> | undefined;
	if (modelUsage && typeof modelUsage === "object" && Object.keys(modelUsage).length > 0) {
		for (const [model, u] of Object.entries(modelUsage)) emit(sessionId, promptId, ms, model, u, sink);
		return;
	}
	emit(sessionId, promptId, ms, typeof update.model === "string" ? update.model : "grok-4", usage, sink);
}

function emit(
	sessionId: string,
	promptId: string,
	ms: number,
	model: string,
	u: Record<string, unknown>,
	sink: SourceSink,
): void {
	const rawIn = safeNum(u.inputTokens);
	const cacheRead = Math.min(rawIn, safeNum(u.cachedReadTokens));
	const cacheWrite = Math.min(rawIn - cacheRead, safeNum(u.cacheCreationTokens));
	const input = Math.max(0, rawIn - cacheRead - cacheWrite);
	const output = safeNum(u.outputTokens);
	if (input + cacheRead + cacheWrite + output === 0) return;
	// Grok Build reports what xAI billed, in ten-billionths of a dollar.
	const ticks = safeNum(u.costUsdTicks);
	const call: UsageCall = {
		key: `${sessionId}:${promptId}:${ms}:${model}`,
		ms,
		provider: "xai",
		model,
		tokens: tokens(input, cacheRead, cacheWrite, 0, output, safeNum(u.reasoningTokens)),
		kind: "main",
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: ticks > 0 ? ticks / 1e10 : undefined,
		trustStored: true,
		effort: undefined,
		error: false,
		aborted: false,
		durationMs: 0,
		agent: undefined,
	};
	sink.turn({ harness: "grok", call, sessionKey: `grok:${sessionId}`, sessionId, cwd: "", afterCompaction: false });
}
