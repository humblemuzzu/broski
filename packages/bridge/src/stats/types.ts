import type { StatsHarness, StatsScanState } from "../contract";
import type { UsageCall } from "./core/call";

export const HARNESSES: readonly StatsHarness[] = [
	"pi",
	"claude",
	"codex",
	"opencode",
	"antigravity",
	"grok",
	"gemini",
];

export const HARNESS_DISPLAY_NAME: Readonly<Record<StatsHarness, string>> = {
	pi: "Pi",
	claude: "Claude Code",
	codex: "Codex",
	opencode: "OpenCode",
	antigravity: "Antigravity",
	grok: "Grok",
	gemini: "Gemini CLI",
};

/** One billed call as a reader saw it, with the session it belongs to. */
export interface TurnEvent {
	readonly harness: StatsHarness;
	readonly call: UsageCall;
	readonly sessionKey: string;
	readonly sessionId: string;
	readonly cwd: string;
	/** The first call after a compaction: its cache rebuild is expected, not a bust. */
	readonly afterCompaction: boolean;
}

/** One sub-agent run, counted once however many files record it. */
export interface RunEvent {
	readonly harness: StatsHarness;
	readonly key: string;
	readonly ms: number;
	readonly sessionKey: string;
	readonly agent: string;
	readonly failed: boolean;
}

export interface SourceCursor {
	readonly path: string;
	readonly harness: StatsHarness;
	readonly dev: number;
	readonly ino: number;
	readonly mtimeMs: number;
	readonly size: number;
	readonly offset: number;
	readonly guardHash: string;
	readonly status: "live" | "retained";
	readonly parserState: string;
}

export interface SourceProgress {
	readonly harness: StatsHarness;
	state: StatsScanState;
	files: number;
	parsedFiles: number;
	bytesRead: number;
	totalBytes: number;
	problem?: string;
}

export interface StatsPaths {
	readonly dbPath: string;
	readonly pricingCachePath: string;
	readonly piSessionsDir: string;
	readonly piSubSessionsDir: string;
	readonly claudeDirs: readonly string[];
	readonly claudeStatsCachePath: string;
	readonly codexHome: string;
	readonly opencodeHome: string;
	readonly antigravityDirs: readonly string[];
	readonly grokHome: string;
	readonly geminiHome: string;
}

export function fnv1a(input: string | Uint8Array): string {
	let hash = 2166136261;
	if (typeof input === "string") {
		for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ input.charCodeAt(i), 16777619);
	} else {
		for (let i = 0; i < input.length; i++) hash = Math.imul(hash ^ (input[i] ?? 0), 16777619);
	}
	return (hash >>> 0).toString(36);
}

/** A 64-bit dual-FNV digest (at most 15 characters) of a long key, to keep SQLite's key B-trees small. */
export function compactKey(raw: string): string {
	if (raw.length <= 20) return raw;
	let h1 = 2166136261;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < raw.length; i++) {
		const c = raw.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 16777619);
		h2 = Math.imul(h2 ^ (c + i), 2246822519);
	}
	return `~${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

export function safeNum(value: unknown): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : 0;
	return Number.isFinite(n) && n > 0 ? n : 0;
}

export function parseMs(value: unknown): number {
	const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Number.NaN;
}

let cachedLocalBucket = Number.NaN;
let cachedLocalKey = "";

export function localDayKey(ms: number): string {
	const bucket = Math.floor(ms / 900_000);
	if (bucket === cachedLocalBucket) return cachedLocalKey;
	const d = new Date(ms);
	const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	cachedLocalBucket = bucket;
	cachedLocalKey = key;
	return key;
}

let cachedUtcHourBucket = Number.NaN;
let cachedUtcHourKey = "";

export function utcHourKey(ms: number): string {
	const bucket = Math.floor(ms / 3_600_000);
	if (bucket === cachedUtcHourBucket) return cachedUtcHourKey;
	const d = new Date(bucket * 3_600_000);
	const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}T${String(d.getUTCHours()).padStart(2, "0")}`;
	cachedUtcHourBucket = bucket;
	cachedUtcHourKey = key;
	return key;
}
