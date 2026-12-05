import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type ClaudeState, claudeEntryUsage } from "../core/readers/claude";
import type { SourceSink } from "./sink";

export interface ClaudeParserState {
	claude: ClaudeState;
	startMs?: number;
	afterCompaction?: boolean;
	/** A sub-agent transcript is one run; it is counted at its first call. */
	runCounted?: boolean;
	runFailed?: boolean;
}

function readSubagentType(file: string): string {
	try {
		const meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")) as Record<string, unknown>;
		if (typeof meta.agentType === "string" && meta.agentType.trim()) return meta.agentType.trim().slice(0, 48);
	} catch {
		// A transcript without a meta file is still a sub-agent's.
	}
	return "subagent";
}

export function initClaudeParser(path: string): ClaudeParserState {
	const subagent = basename(dirname(path)) === "subagents";
	return { claude: subagent ? { subagent: readSubagentType(path) } : {} };
}

function matches(buf: Buffer): boolean {
	return (
		buf.includes('"type":"assistant"') || buf.includes('"type":"cost-state"') || buf.includes('"compact_boundary"')
	);
}

function sessionIdOf(state: ClaudeParserState, path: string): string {
	return (
		state.claude.sessionId || (state.claude.subagent ? basename(dirname(dirname(path))) : basename(path, ".jsonl"))
	);
}

export function parseClaudeLine(state: ClaudeParserState, buf: Buffer, sink: SourceSink): void {
	if (!matches(buf)) return;
	let entry: Record<string, any>;
	try {
		entry = JSON.parse(buf.toString("utf8"));
	} catch {
		return;
	}
	if (!entry || typeof entry !== "object") return;
	if (entry.type === "system" && entry.subtype === "compact_boundary") {
		state.afterCompaction = true;
		return;
	}
	const usage = claudeEntryUsage(state.claude, entry);
	if (usage.ledger) sink.ledger(usage.ledger.sessionId, JSON.stringify(usage.ledger.models), state.claude.cwd ?? "");
	const sessionId = sessionIdOf(state, sink.path);
	const sessionKey = `claude:${sessionId}`;
	for (const call of usage.calls) {
		state.startMs ??= call.ms;
		sink.turn({
			harness: "claude",
			call,
			sessionKey,
			sessionId,
			cwd: state.claude.cwd ?? "",
			afterCompaction: Boolean(state.afterCompaction),
		});
		if (call.agent === "advisor")
			sink.run({ harness: "claude", key: call.key, ms: call.ms, sessionKey, agent: "advisor", failed: false });
	}
	if (usage.calls.length) state.afterCompaction = false;
	if (state.claude.subagent && usage.calls.length) {
		const failed = usage.calls.some((c) => c.error);
		if (!state.runCounted || (failed && !state.runFailed)) {
			state.runCounted = true;
			state.runFailed ||= failed;
			const first = usage.calls[0];
			sink.run({
				harness: "claude",
				key: `file:${basename(sink.path, ".jsonl")}`,
				ms: first?.ms ?? 0,
				sessionKey,
				agent: state.claude.subagent,
				failed: Boolean(state.runFailed),
			});
		}
	}
}
