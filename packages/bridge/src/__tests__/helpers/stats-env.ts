import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatsEngine } from "../../stats/engine";
import type { StatsPaths } from "../../stats/types";

/** A throwaway home for the stats engine: every agent directory exists and is empty. */
export interface StatsEnv {
	readonly root: string;
	readonly paths: StatsPaths;
	dispose(): void;
}

export function statsEnv(): StatsEnv {
	const root = mkdtempSync(join(tmpdir(), "broski-stats-test-"));
	const paths: StatsPaths = {
		dbPath: join(root, "broski", "stats.sqlite"),
		pricingCachePath: join(root, "broski", "pricing-cache.json"),
		piSessionsDir: join(root, "pi", "sessions"),
		piSubSessionsDir: join(root, "pi", "sessions-sub"),
		claudeDirs: [join(root, "claude", "projects")],
		claudeStatsCachePath: join(root, "claude", "stats-cache.json"),
		codexHome: join(root, "codex"),
		opencodeHome: join(root, "opencode"),
		antigravityDirs: [join(root, "antigravity-cli")],
		grokHome: join(root, "grok"),
		geminiHome: join(root, "gemini-tmp"),
	};
	for (const d of [
		paths.piSessionsDir,
		paths.piSubSessionsDir,
		paths.claudeDirs[0] as string,
		join(paths.codexHome, "sessions"),
		paths.opencodeHome,
		join(root, "antigravity-cli", "conversations"),
		join(paths.grokHome, "sessions"),
		paths.geminiHome,
	]) {
		mkdirSync(d, { recursive: true });
	}
	return { root, paths, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

export function writeJsonl(path: string, entries: readonly unknown[]): void {
	writeFileSync(path, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
}

/** A factory of throwaway homes, each disposed after the test that made it. Call once per test file. */
export function useStatsEnvs(): () => StatsEnv {
	const envs: StatsEnv[] = [];
	afterEach(() => {
		while (envs.length) envs.pop()?.dispose();
	});
	return () => {
		const e = statsEnv();
		envs.push(e);
		return e;
	};
}

/** An engine that has scanned `e` once, with the bundled prices only. */
export async function scanned(e: StatsEnv): Promise<StatsEngine> {
	const engine = new StatsEngine(e.paths, { disableRemotePricing: true });
	await engine.scan();
	return engine;
}

export const iso = (ms: number) => new Date(ms).toISOString();

/** A pi assistant message entry; `cost` is what pi stored. */
export function piTurn(
	ms: number,
	usage: Record<string, unknown>,
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		type: "message",
		timestamp: iso(ms),
		message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", timestamp: ms, usage, ...extra },
	};
}
