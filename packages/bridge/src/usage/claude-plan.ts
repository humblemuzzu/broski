/**
 * Claude's plan usage as the user's own Claude Code reports it (Claude Code adapter README D14): each `rate_limit_event`
 * of a session this bridge hosts is a reading of the windows that API response named. The meter is the last reading of
 * each window, as of when the CLI reported it, kept in one file across restarts. Nothing is read from Claude's sign-in
 * and nothing is asked of Anthropic: with no reading yet there is no Claude meter. A window past its reset is left out
 * until a session reports it again, since its use since then is unknown.
 */

import { z } from "zod";
import { MAX_USAGE_WINDOWS, Timestamp, UsageWindow } from "../contract";
import { jsonFile } from "./json-file";
import type { PlanReading, PlanSource } from "./plan-source";

export interface ClaudePlan {
	readonly source: PlanSource;
	/** The windows the CLI reported at `at` (epoch ms): each replaces what was known of it. */
	note(windows: readonly UsageWindow[], at: number): void;
}

const Kept = z.strictObject({ at: Timestamp, window: UsageWindow });
type Kept = z.infer<typeof Kept>;
const StoredPlan = z.object({ version: z.literal(1), windows: z.array(Kept).max(MAX_USAGE_WINDOWS) });

/** `path`: `<broskiDir>/usage/claude.json`, read at the first use. */
export function claudePlan(path: string, log: (message: string) => void, now: () => number = Date.now): ClaudePlan {
	const file = jsonFile(path, StoredPlan, log);
	let known: Map<string, Kept> | undefined;
	const kept = () => {
		known ??= new Map((file.load()?.windows ?? []).map((entry) => [entry.window.id, entry]));
		return known;
	};
	return {
		note(windows, at) {
			const map = kept();
			for (const window of windows) {
				map.delete(window.id);
				map.set(window.id, { at, window });
			}
			while (map.size > MAX_USAGE_WINDOWS) map.delete(map.keys().next().value ?? "");
			file.save({ version: 1, windows: [...map.values()] });
		},
		source: {
			plan: "claude",
			displayName: "Claude",
			read: async () => readingOf([...kept().values()], now()),
		},
	};
}

/** The windows still running; `readAt` is the oldest of their readings, so the meter never looks newer than it is. */
function readingOf(entries: readonly Kept[], at: number): PlanReading | undefined {
	const current = entries.filter(({ window }) => window.resetsAt === undefined || window.resetsAt > at);
	if (current.length === 0) return undefined;
	return { windows: current.map(({ window }) => window), readAt: Math.min(...current.map((entry) => entry.at)) };
}
