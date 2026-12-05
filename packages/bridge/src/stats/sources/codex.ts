import { basename } from "node:path";
import { type Speed, tokens, type UsageCall } from "../core/call";
import { fnv1a, parseMs, safeNum } from "../types";
import type { SourceSink } from "./sink";

const HEAD_BYTES = 260;
const TYPE_RE = /"type":"([a-z_]+)"/g;
const TIMESTAMP_RE = /"timestamp":"([^"]+)"/;
const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/;

export interface CodexParserState {
	headerSeen?: boolean;
	sessionId?: string;
	parentId?: string;
	cwd?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	speed?: Speed;
	isSubagent?: boolean;
	subagentName?: string;
	runCounted?: boolean;
	afterCompaction?: boolean;
	lastInfoHash?: string;
	totals?: [number, number, number, number];
	/** The rollout logs a `token_usage_record` per response, which then supersedes its `token_count` events. */
	usageRecords?: boolean;
}

export function initCodexState(): CodexParserState {
	return { provider: "openai", speed: "standard" };
}

export function parseCodexLine(state: CodexParserState, buf: Buffer, sink: SourceSink): void {
	const head = buf.subarray(0, Math.min(buf.length, HEAD_BYTES)).toString("latin1");
	TYPE_RE.lastIndex = 0;
	const outer = TYPE_RE.exec(head)?.[1];
	const inner = outer ? TYPE_RE.exec(head)?.[1] : undefined;
	if (!outer) return;
	if (
		outer !== "session_meta" &&
		outer !== "turn_context" &&
		outer !== "compacted" &&
		outer !== "token_usage_record" &&
		!(outer === "event_msg" && (inner === "token_count" || inner === "thread_settings_applied"))
	) {
		return;
	}
	const ms = parseMs(TIMESTAMP_RE.exec(head)?.[1]);
	if (!Number.isFinite(ms)) return;
	let parsed: Record<string, unknown>;
	try {
		const raw = JSON.parse(buf.toString("utf8")) as unknown;
		if (!raw || typeof raw !== "object") return;
		parsed = raw as Record<string, unknown>;
	} catch {
		return;
	}
	const payload = parsed.payload as Record<string, unknown> | undefined;
	switch (outer) {
		case "session_meta":
			onSessionMeta(state, payload);
			return;
		case "turn_context":
			if (typeof payload?.model === "string") state.model = payload.model;
			if (typeof payload?.effort === "string") state.thinking = payload.effort;
			if (!state.cwd && typeof payload?.cwd === "string") state.cwd = payload.cwd;
			return;
		case "compacted":
			state.afterCompaction = true;
			return;
		case "token_usage_record":
			onTokenUsageRecord(state, payload, ms, sink);
			return;
		case "event_msg":
			if (inner === "token_count") {
				onTokenCount(state, payload?.info as Record<string, unknown> | undefined, ms, sink);
			} else if (inner === "thread_settings_applied") {
				const ts = payload?.thread_settings as Record<string, unknown> | undefined;
				if (!state.model && typeof ts?.model === "string") state.model = ts.model;
				state.speed = parseServiceTier(ts?.service_tier);
			}
			return;
	}
}

function onSessionMeta(state: CodexParserState, p: Record<string, unknown> | undefined): void {
	if (state.headerSeen || !p) return;
	state.headerSeen = true;
	if (typeof p.cwd === "string") state.cwd = p.cwd;
	if (typeof p.model_provider === "string" && p.model_provider) state.provider = p.model_provider;
	if (typeof p.id === "string" && p.id) state.sessionId = p.id;
	if (typeof p.forked_from_id === "string" && p.forked_from_id) state.parentId = p.forked_from_id;
	const sub = (p.source as Record<string, unknown> | undefined)?.subagent;
	if (!sub) return;
	const name =
		typeof sub === "string"
			? sub
			: typeof (sub as Record<string, unknown>).other === "string"
				? String((sub as Record<string, unknown>).other)
				: Object.keys(sub as Record<string, unknown>)[0];
	const spawn = (sub as Record<string, unknown>).thread_spawn as Record<string, unknown> | undefined;
	const parent =
		(typeof p.parent_thread_id === "string" && p.parent_thread_id) ||
		(typeof spawn?.parent_thread_id === "string" && spawn.parent_thread_id) ||
		(typeof p.session_id === "string" && p.session_id !== p.id ? p.session_id : undefined);
	if (parent) {
		state.isSubagent = true;
		state.subagentName = (name || "subagent").slice(0, 48);
		state.parentId = parent;
	}
}

function onTokenUsageRecord(
	state: CodexParserState,
	payload: Record<string, unknown> | undefined,
	ms: number,
	sink: SourceSink,
): void {
	const usage = payload?.usage as Record<string, unknown> | undefined;
	if (!usage) return;
	state.usageRecords = true;
	const responseId = typeof payload?.response_id === "string" ? payload.response_id : "";
	emitCodexUsage(state, usage, ms, responseId ? `resp:${responseId}` : undefined, sink);
}

function onTokenCount(
	state: CodexParserState,
	info: Record<string, unknown> | undefined,
	ms: number,
	sink: SourceSink,
): void {
	if (!info || state.usageRecords) return;
	// Consecutive token_count emissions repeat byte for byte (~46% of events in real rollouts).
	const infoHash = fnv1a(JSON.stringify(info));
	if (state.lastInfoHash === infoHash) return;
	state.lastInfoHash = infoHash;
	const total = info.total_token_usage as Record<string, unknown> | undefined;
	const last = info.last_token_usage as Record<string, unknown> | undefined;
	if (!total && !last) return;
	const curTotals: [number, number, number, number] | undefined = total
		? [
				safeNum(total.input_tokens),
				safeNum(total.cached_input_tokens),
				safeNum(total.output_tokens),
				safeNum(total.reasoning_output_tokens),
			]
		: undefined;
	if (curTotals && state.totals && curTotals.every((v, i) => v === state.totals?.[i])) return;
	// Cumulative counters that drop are either a restart (start over from zero) or a correction (ignored).
	let prev = state.totals ?? [0, 0, 0, 0];
	if (curTotals && state.totals) {
		const dropped = curTotals[0] < state.totals[0] || curTotals[2] < state.totals[2];
		if (dropped) {
			const isRestart = curTotals[0] <= state.totals[0] * 0.1 && curTotals[2] <= state.totals[2] * 0.1;
			if (!isRestart) return;
			prev = [0, 0, 0, 0];
		}
	}
	let inc: Record<string, unknown> | undefined = last;
	if (!inc && curTotals) {
		inc = {
			input_tokens: Math.max(0, curTotals[0] - prev[0]),
			cached_input_tokens: Math.max(0, curTotals[1] - prev[1]),
			output_tokens: Math.max(0, curTotals[2] - prev[2]),
			reasoning_output_tokens: Math.max(0, curTotals[3] - prev[3]),
		};
	}
	let key: string | undefined;
	if (curTotals) {
		state.totals = curTotals;
		// A forked or resumed rollout replays its parent's events under the parent's id: the replay keys equal the originals.
		key = `tot:${state.parentId ?? sessionIdOf(state, sink.path)}:${curTotals.join(":")}:${safeNum(total?.total_tokens)}`;
	}
	if (inc) emitCodexUsage(state, inc, ms, key, sink);
}

function emitCodexUsage(
	state: CodexParserState,
	inc: Record<string, unknown>,
	ms: number,
	key: string | undefined,
	sink: SourceSink,
): void {
	// OpenAI's input_tokens include cached_input_tokens: subtract so cached tokens are not billed twice.
	const prompt = safeNum(inc.input_tokens);
	const cacheRead = Math.min(prompt, Math.max(safeNum(inc.cached_input_tokens), safeNum(inc.cache_read_input_tokens)));
	const cacheWrite = Math.min(prompt - cacheRead, safeNum(inc.cache_write_input_tokens));
	const input = Math.max(0, prompt - cacheRead - cacheWrite);
	const output = safeNum(inc.output_tokens);
	if (input + output + cacheRead + cacheWrite === 0) return;
	const sessionId = state.parentId && state.isSubagent ? state.parentId : sessionIdOf(state, sink.path);
	const sessionKey = `codex:${sessionId}`;
	const call: UsageCall = {
		key: key ?? `fp:${ms}:${input}:${output}:${cacheRead}:${cacheWrite}`,
		ms,
		provider: state.provider ?? "openai",
		model: state.model ?? "unknown",
		tokens: tokens(input, cacheRead, cacheWrite, 0, output, safeNum(inc.reasoning_output_tokens)),
		kind: state.isSubagent ? "subagent" : "main",
		webSearches: 0,
		speed: state.speed ?? "standard",
		geo: "global",
		storedUsd: undefined,
		trustStored: false,
		effort: state.thinking,
		error: false,
		aborted: false,
		durationMs: 0,
		agent: state.isSubagent ? state.subagentName : undefined,
	};
	sink.turn({
		harness: "codex",
		call,
		sessionKey,
		sessionId,
		cwd: state.cwd ?? "",
		afterCompaction: Boolean(state.afterCompaction),
	});
	state.afterCompaction = false;
	if (state.isSubagent && !state.runCounted) {
		state.runCounted = true;
		sink.run({
			harness: "codex",
			key: `rollout:${sessionIdOf(state, sink.path)}`,
			ms,
			sessionKey,
			agent: state.subagentName ?? "subagent",
			failed: false,
		});
	}
}

function sessionIdOf(state: CodexParserState, sourcePath: string): string {
	return state.sessionId || UUID_RE.exec(sourcePath)?.[1] || basename(sourcePath);
}

function parseServiceTier(value: unknown): Speed {
	if (value === "priority" || value === "fast") return "fast";
	if (value === "ultrafast") return "ultrafast";
	if (value === "flex") return "flex";
	return "standard";
}
