import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { StatsHarness } from "../contract";
import { CacheBusts } from "./cache-busts";
import { type PiContext, piChildIds } from "./core/readers/pi";
import type { StatsPricing } from "./pricing";
import { scanAntigravity } from "./scan-agy";
import { scanClaudeArchive, scanClaudeResiduals } from "./scan-claude";
import { scanGemini, scanOpencode } from "./scan-db";
import { type JsonlReader, scanJsonlFiles } from "./scan-jsonl";
import { ScanWriter } from "./scan-writer";
import { type ClaudeParserState, initClaudeParser, parseClaudeLine } from "./sources/claude";
import { type CodexParserState, initCodexState, parseCodexLine } from "./sources/codex";
import { parseGrokLine } from "./sources/grok";
import { initPiParser, type PiParserState, parsePiLine, piSessionStart } from "./sources/pi";
import type { StatsStore } from "./store";
import { walkFiles } from "./stream";
import { HARNESSES, type SourceProgress, type StatsPaths } from "./types";

/** Bump a harness's version when its reader's output changes: its live sources are read again from scratch. */
const PARSER_VERSIONS: Readonly<Record<StatsHarness, string>> = {
	pi: "1",
	claude: "1",
	codex: "1",
	opencode: "1",
	antigravity: "1",
	grok: "1",
	gemini: "1",
};

export function defaultStatsPaths(piAgentDir: string, broskiDir: string): StatsPaths {
	const home = process.env.HOME || homedir();
	const claudeEnv =
		process.env.CLAUDE_CONFIG_DIRS?.split(",")
			.map((s) => s.trim())
			.filter(Boolean) ?? [];
	const claudeSingle = process.env.CLAUDE_CONFIG_DIR?.trim();
	const claudeDirs = [
		...new Set([
			...claudeEnv.map((d) => join(d, "projects")),
			...(claudeSingle ? [join(claudeSingle, "projects")] : []),
			join(home, ".claude", "projects"),
			join(home, ".config", "claude", "projects"),
			join(home, "Library", "Application Support", "Claude", "local-agent-mode-sessions"),
		]),
	];
	const xdgData = process.env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
	return {
		dbPath: join(broskiDir, "stats", "stats.sqlite"),
		pricingCachePath: join(broskiDir, "stats", "pricing-cache.json"),
		piSessionsDir: process.env.PI_CODING_AGENT_SESSION_DIR?.trim() || join(piAgentDir, "sessions"),
		piSubSessionsDir: join(piAgentDir, "sessions-sub"),
		claudeDirs,
		claudeStatsCachePath: join(claudeSingle || join(home, ".claude"), "stats-cache.json"),
		codexHome: process.env.CODEX_HOME?.trim() || join(home, ".codex"),
		opencodeHome: process.env.OPENCODE_DATA_DIR?.trim() || join(xdgData, "opencode"),
		antigravityDirs: [join(home, ".gemini", "antigravity"), join(home, ".gemini", "antigravity-cli")],
		grokHome: process.env.GROK_HOME?.trim() || join(home, ".grok"),
		geminiHome: join(home, ".gemini", "tmp"),
	};
}

function isCodexRollout(path: string): boolean {
	const name = basename(path);
	return name.startsWith("rollout-") && (name.endsWith(".jsonl") || name.endsWith(".jsonl.zst"));
}

const CLAUDE: JsonlReader<ClaudeParserState> = {
	init: initClaudeParser,
	line: parseClaudeLine,
	sessionStart: (s) => s.startMs ?? 0,
};
const CODEX: JsonlReader<CodexParserState> = { init: initCodexState, line: parseCodexLine, sessionStart: () => 0 };
const GROK: JsonlReader<Record<string, never>> = {
	init: () => ({}),
	line: (_s, buf, sink) => parseGrokLine(buf, sink),
	sessionStart: () => 0,
};

export class StatsScanner {
	readonly progress = new Map<StatsHarness, SourceProgress>();
	private readonly busts = new CacheBusts();

	constructor(
		private readonly store: StatsStore,
		private readonly pricing: StatsPricing,
		private readonly paths: StatsPaths,
	) {
		for (const h of HARNESSES)
			this.progress.set(h, { harness: h, state: "fresh", files: 0, parsedFiles: 0, bytesRead: 0, totalBytes: 0 });
	}

	/** Drops what an older reader produced, so its sources are read again with the current one. */
	applyParserVersions(): void {
		for (const h of HARNESSES) {
			const key = `parser:${h}`;
			if (this.store.meta(key) === PARSER_VERSIONS[h]) continue;
			this.store.resetHarness(h);
			this.store.setMeta(key, PARSER_VERSIONS[h]);
		}
	}

	async scanAll(signal?: AbortSignal): Promise<{ changed: boolean }> {
		const writer = new ScanWriter(this.store, this.pricing, this.busts);
		const prog = (h: StatsHarness) => this.progress.get(h) as SourceProgress;
		let changed = false;
		const p = this.paths;
		changed =
			(await scanJsonlFiles("claude", await this.claudeFiles(), CLAUDE, this.store, writer, prog("claude"), signal)) ||
			changed;
		if (!signal?.aborted) changed = scanClaudeArchive(p.claudeStatsCachePath, this.store, writer) || changed;
		if (!signal?.aborted) changed = scanClaudeResiduals(this.store, writer) || changed;
		changed =
			(await scanJsonlFiles("codex", await this.codexFiles(), CODEX, this.store, writer, prog("codex"), signal)) ||
			changed;
		if (!signal?.aborted)
			changed = (await scanOpencode(p.opencodeHome, this.store, writer, prog("opencode"))) || changed;
		changed =
			(await scanJsonlFiles("pi", await this.piFiles(), this.piReader(), this.store, writer, prog("pi"), signal)) ||
			changed;
		if (!signal?.aborted)
			changed = (await scanAntigravity(p.antigravityDirs, this.store, writer, prog("antigravity"))) || changed;
		const grokFiles = await walkFiles([join(p.grokHome, "sessions")], (f) => basename(f) === "updates.jsonl");
		changed = (await scanJsonlFiles("grok", grokFiles, GROK, this.store, writer, prog("grok"), signal)) || changed;
		if (!signal?.aborted) changed = (await scanGemini(p.geminiHome, this.store, writer, prog("gemini"))) || changed;
		writer.finish();
		this.store.pruneOldHourly();
		if (changed) this.store.shrinkMemory();
		return { changed };
	}

	private piReader(): JsonlReader<PiParserState> {
		const subDir = this.paths.piSubSessionsDir;
		const children = piChildIds(subDir);
		const parents = new Map<string, boolean>();
		const ctx: PiContext = {
			parentExists: (path) => {
				const known = parents.get(path);
				if (known !== undefined) return known;
				const exists = existsSync(path);
				parents.set(path, exists);
				return exists;
			},
			childExists: (id) => children.has(id),
		};
		return {
			init: (path) => initPiParser(path, path.startsWith(`${subDir}/`)),
			line: (state, buf, sink) => parsePiLine(state, buf, sink, ctx),
			sessionStart: piSessionStart,
		};
	}

	private async piFiles(): Promise<string[]> {
		return walkFiles([this.paths.piSessionsDir, this.paths.piSubSessionsDir], (f) => f.endsWith(".jsonl"));
	}

	private async claudeFiles(): Promise<string[]> {
		const roots = this.paths.claudeDirs.filter(existsSync);
		return walkFiles(
			roots,
			(f) => (f.endsWith(".jsonl") || f.endsWith(".jsonl.zst")) && basename(f) !== "journal.jsonl",
		);
	}

	/** Plain `.jsonl` wins over `.jsonl.zst`, and `sessions/` over `archived_sessions/`. */
	private async codexFiles(): Promise<string[]> {
		const active = await walkFiles([join(this.paths.codexHome, "sessions")], isCodexRollout);
		const archived = await walkFiles([join(this.paths.codexHome, "archived_sessions")], isCodexRollout);
		const byStem = new Map<string, string>();
		for (const list of [active, archived]) {
			for (const f of list) {
				const stem = basename(f).replace(/\.zst$/, "");
				const existing = byStem.get(stem);
				if (!existing || (existing.endsWith(".zst") && !f.endsWith(".zst"))) byStem.set(stem, f);
			}
		}
		return [...byStem.values()];
	}
}
