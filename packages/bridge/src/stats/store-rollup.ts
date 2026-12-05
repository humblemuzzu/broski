import type { Database } from "bun:sqlite";
import type { StatsHarness } from "../contract";
import { utcHourKey } from "./types";

/** The aggregate tables are functions of `calls` (rows marked `best`) and `runs`; these rebuild them for what changed. */

const IDLE_GAP_MS = 10 * 60_000;
export const HOURLY_RETENTION_MS = 72 * 3_600_000;

export interface Touched {
	readonly days: ReadonlyMap<StatsHarness, ReadonlySet<string>>;
	readonly hours: ReadonlyMap<StatsHarness, ReadonlySet<string>>;
	readonly sessions: ReadonlySet<string>;
}

const TOKENS = "uncached_input + cached_input + cache_write + output";

const USAGE_SUMS = `SUM(turns), SUM(uncached_input), SUM(cached_input), SUM(cache_write), SUM(cache_write_1h), SUM(output), SUM(reasoning),
	SUM(cost_input), SUM(cost_output), SUM(cost_cache_read), SUM(cost_cache_write), SUM(cost_total), SUM(speed_premium), SUM(cache_savings),
	SUM(duration_ms), SUM(CASE WHEN duration_ms > 0 THEN output ELSE 0 END), SUM(errors)`;

const UNPRICED_SUMS = `SUM(CASE WHEN cost_source = 'unpriced' THEN turns ELSE 0 END), SUM(CASE WHEN cost_source = 'unpriced' THEN ${TOKENS} ELSE 0 END)`;

const GROUP = "model, provider, speed_tier, context_tier, cost_source, price_sig";

const DAILY_COLUMNS = `day, harness, ${GROUP}, turns, uncached_input, cached_input, cache_write, cache_write_1h, output, reasoning,
	cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, speed_premium, cache_savings, duration_ms, timed_output, errors,
	busts, idle_busts, bust_cost, unpriced_turns, unpriced_tokens`;

const HOURLY_COLUMNS = `hour_key, harness, ${GROUP}, turns, uncached_input, cached_input, cache_write, cache_write_1h, output, reasoning,
	cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, speed_premium, cache_savings, duration_ms, timed_output, errors,
	unpriced_turns, unpriced_tokens`;

function dailySelect(where: string): string {
	return `INSERT INTO turns_daily (${DAILY_COLUMNS})
		SELECT day, harness, ${GROUP}, ${USAGE_SUMS}, SUM(busts), SUM(idle_busts), SUM(bust_cost), ${UNPRICED_SUMS}
		FROM calls WHERE best = 1 ${where} GROUP BY day, harness, ${GROUP}`;
}

function projectSelect(where: string): string {
	return `INSERT INTO project_daily (day, harness, project_id, project_name, turns, total_tokens, cost_usd, last_ms)
		SELECT day, harness, project_id, MAX(project_name), SUM(turns), SUM(${TOKENS}), SUM(cost_total), MAX(ms)
		FROM calls WHERE best = 1 AND project_id != 'unknown' ${where} GROUP BY day, harness, project_id`;
}

/** Spend by agent from the calls sub-agents made, runs by agent from the runs table, each run once. */
function agentSelect(callsWhere: string, runsWhere: string): string {
	return `INSERT INTO subagents_daily (day, harness, agent_name, runs, turns, total_tokens, cost_usd, failures)
		SELECT day, harness, agent, SUM(runs), SUM(turns), SUM(tokens), SUM(cost), SUM(failures) FROM (
			SELECT day, harness, agent, 0 AS runs, turns, ${TOKENS} AS tokens, cost_total AS cost, 0 AS failures
				FROM calls WHERE best = 1 AND agent != '' ${callsWhere}
			UNION ALL
			SELECT MIN(day), harness, MIN(agent), 1, 0, 0, 0, MAX(failed) FROM runs WHERE 1 ${runsWhere} GROUP BY harness, run_key
		) GROUP BY day, harness, agent`;
}

export function rollupDays(db: Database, days: ReadonlyMap<StatsHarness, ReadonlySet<string>>): void {
	const del = ["turns_daily", "project_daily", "subagents_daily"].map((t) =>
		db.prepare(`DELETE FROM ${t} WHERE harness = ? AND day = ?`),
	);
	const daily = db.prepare(dailySelect("AND harness = ?1 AND day = ?2"));
	const project = db.prepare(projectSelect("AND harness = ?1 AND day = ?2"));
	const agents = db.prepare(agentSelect("AND harness = ?1 AND day = ?2", "AND harness = ?1 AND day = ?2"));
	for (const [harness, set] of days) {
		for (const day of set) {
			for (const d of del) d.run(harness, day);
			daily.run(harness, day);
			project.run(harness, day);
			agents.run(harness, day);
		}
	}
}

export function rollupHours(db: Database, hours: ReadonlyMap<StatsHarness, ReadonlySet<string>>, now: number): void {
	const cutoff = utcHourKey(now - HOURLY_RETENTION_MS);
	const del = db.prepare("DELETE FROM turns_hourly WHERE harness = ? AND hour_key = ?");
	const ins = db.prepare(
		`INSERT INTO turns_hourly (${HOURLY_COLUMNS})
		 SELECT hour_key, harness, ${GROUP}, ${USAGE_SUMS}, ${UNPRICED_SUMS}
		 FROM calls WHERE best = 1 AND harness = ?1 AND hour_key = ?2 GROUP BY hour_key, harness, ${GROUP}`,
	);
	for (const [harness, set] of hours) {
		for (const hour of set) {
			if (hour < cutoff) continue;
			del.run(harness, hour);
			ins.run(harness, hour);
		}
	}
}

interface SessionCall {
	ms: number;
	day: string;
	hour_key: string;
	harness: StatsHarness;
	project_id: string;
}

/**
 * A session's presence per day and hour, and its active time there: the gap before each call counts when it is
 * shorter than the idle gap. Rebuilt whole per session, since a call anywhere changes the gaps around it.
 */
export function rollupSessions(db: Database, sessions: ReadonlySet<string>): void {
	const del = db.prepare("DELETE FROM session_days WHERE session_key = ?");
	const calls = db.prepare(
		"SELECT ms, day, hour_key, harness, project_id FROM calls WHERE best = 1 AND session_key = ? ORDER BY ms",
	);
	const ins = db.prepare(
		"INSERT INTO session_days (day, hour_key, harness, session_key, project_id, active_ms) VALUES (?, ?, ?, ?, ?, ?)",
	);
	for (const sessionKey of sessions) {
		if (!sessionKey) continue;
		del.run(sessionKey);
		writeSessionDays(sessionKey, calls.all(sessionKey) as SessionCall[], ins);
	}
}

function writeSessionDays(
	sessionKey: string,
	rows: readonly SessionCall[],
	ins: { run: (...args: (string | number)[]) => unknown },
): void {
	const slots = new Map<
		string,
		{ day: string; hour: string; harness: StatsHarness; project: string; active: number }
	>();
	let last: number | undefined;
	for (const r of rows) {
		const key = `${r.day}\u0000${r.hour_key}`;
		const slot = slots.get(key) ?? {
			day: r.day,
			hour: r.hour_key,
			harness: r.harness,
			project: r.project_id,
			active: 0,
		};
		const gap = last === undefined ? 0 : r.ms - last;
		if (gap > 0 && gap <= IDLE_GAP_MS) slot.active += gap;
		if (slot.project === "unknown" && r.project_id !== "unknown") slot.project = r.project_id;
		slots.set(key, slot);
		last = r.ms;
	}
	for (const s of slots.values()) ins.run(s.day, s.hour, s.harness, sessionKey, s.project, s.active);
}

export function pruneHourly(db: Database, now: number): void {
	db.run("DELETE FROM turns_hourly WHERE hour_key < ?", [utcHourKey(now - HOURLY_RETENTION_MS)]);
}
