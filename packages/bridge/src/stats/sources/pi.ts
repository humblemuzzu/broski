import { basename } from "node:path";
import { initPiState, type PiContext, type PiState, piChildId, piEntryUsage } from "../core/readers/pi";
import type { SourceSink } from "./sink";

/** Lines that can carry usage or the state later usage reads; anything else is skipped without parsing. */
const STATE_MARKERS = [
	'"type":"session"',
	'"type":"model_change"',
	'"type":"thinking_level_change"',
	'"type":"session_info"',
	'"type":"compaction"',
];
const USAGE_MARKERS = [
	'"role":"assistant"',
	'"role":"toolResult"',
	'"type":"custom"',
	'"type":"custom_message"',
	'"type":"usage"',
	'"type":"branch_summary"',
];

export interface PiParserState {
	pi: PiState;
	afterCompaction?: boolean;
	/** Set once the file is known to be another harness's import; nothing after it is read. */
	dropped?: boolean;
}

export function initPiParser(path: string, inSubDir: boolean): PiParserState {
	return { pi: initPiState(inSubDir ? piChildId(basename(path)) : undefined) };
}

function matches(buf: Buffer): boolean {
	const rawHead = buf.toString("latin1", 0, Math.min(buf.length, 512));
	const head = rawHead.includes('": "') ? rawHead.replace(/": "/g, '":"') : rawHead;
	for (let i = 0; i < STATE_MARKERS.length; i += 1) {
		if (head.includes(STATE_MARKERS[i]!)) return true;
	}
	for (let i = 0; i < USAGE_MARKERS.length; i += 1) {
		if (head.includes(USAGE_MARKERS[i]!)) return buf.includes('"usage"');
	}
	return false;
}

export function parsePiLine(state: PiParserState, buf: Buffer, sink: SourceSink, ctx: PiContext): void {
	if (state.dropped || !matches(buf)) return;
	let entry: Record<string, any>;
	try {
		entry = JSON.parse(buf.toString("utf8"));
	} catch {
		return;
	}
	if (!entry || typeof entry !== "object") return;
	const usage = piEntryUsage(state.pi, entry, ctx);
	if (state.pi.importOf) {
		state.dropped = true;
		sink.dropSource();
		return;
	}
	if (entry.type === "compaction") state.afterCompaction = true;
	const sessionId = state.pi.sessionId || basename(sink.path, ".jsonl");
	const sessionKey = `pi:${sessionId}`;
	for (const call of usage.calls) {
		sink.turn({
			harness: "pi",
			call,
			sessionKey,
			sessionId,
			cwd: state.pi.cwd ?? "",
			afterCompaction: Boolean(state.afterCompaction) && call.kind === "main",
		});
		if (call.kind === "main") state.afterCompaction = false;
	}
	usage.runs.forEach((run, i) => {
		sink.run({
			harness: "pi",
			key: run.continueId
				? `${run.continueId}@${typeof entry.id === "string" ? entry.id : run.ms}`
				: `${sessionId}:${typeof entry.id === "string" ? entry.id : run.ms}:${i}`,
			ms: run.ms,
			sessionKey,
			agent: run.agent,
			failed: run.failed,
		});
	});
	for (const child of usage.children) sink.link(`pi:${child}`, sessionKey);
}

export function piSessionStart(state: PiParserState): number {
	return state.pi.startMs ?? 0;
}
