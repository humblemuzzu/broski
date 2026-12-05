/** A store written under another version is dropped and rebuilt: every table below is derived from the agents' files. */
export const SCHEMA_VERSION = "4";

/** Every table any version created, so a rebuild leaves none behind. */
export const TABLES = [
	"meta",
	"sources",
	"dirty",
	"calls",
	"runs",
	"links",
	"ledgers",
	"turns_daily",
	"turns_hourly",
	"session_days",
	"project_daily",
	"subagents_daily",
	"dedup",
	"sessions",
] as const;

export const SCHEMA = `
	CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE IF NOT EXISTS sources (
		id INTEGER PRIMARY KEY,
		path TEXT NOT NULL UNIQUE,
		harness TEXT NOT NULL,
		dev INTEGER NOT NULL,
		ino INTEGER NOT NULL,
		mtime_ms REAL NOT NULL,
		size INTEGER NOT NULL,
		offset INTEGER NOT NULL,
		guard_hash TEXT NOT NULL,
		status TEXT NOT NULL,
		parser_state TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS idx_sources_harness ON sources(harness, status);
	CREATE TABLE IF NOT EXISTS dirty (
		kind TEXT NOT NULL,
		harness TEXT NOT NULL,
		value TEXT NOT NULL,
		PRIMARY KEY (kind, harness, value)
	);
	CREATE TABLE IF NOT EXISTS calls (
		harness TEXT NOT NULL,
		call_key TEXT NOT NULL,
		source_id INTEGER NOT NULL,
		ms INTEGER NOT NULL,
		day TEXT NOT NULL,
		hour_key TEXT NOT NULL,
		session_key TEXT NOT NULL,
		session_start_ms INTEGER NOT NULL,
		project_id TEXT NOT NULL,
		project_name TEXT NOT NULL,
		raw_provider TEXT NOT NULL,
		raw_model TEXT NOT NULL,
		provider TEXT NOT NULL,
		model TEXT NOT NULL,
		kind TEXT NOT NULL,
		agent TEXT NOT NULL,
		speed_tier TEXT NOT NULL,
		geo TEXT NOT NULL,
		web_searches INTEGER NOT NULL,
		stored_usd REAL NOT NULL,
		trust_stored INTEGER NOT NULL,
		uncached_input INTEGER NOT NULL,
		cached_input INTEGER NOT NULL,
		cache_write INTEGER NOT NULL,
		cache_write_1h INTEGER NOT NULL,
		output INTEGER NOT NULL,
		reasoning INTEGER NOT NULL,
		cost_input REAL NOT NULL,
		cost_output REAL NOT NULL,
		cost_cache_read REAL NOT NULL,
		cost_cache_write REAL NOT NULL,
		cost_total REAL NOT NULL,
		speed_premium REAL NOT NULL,
		cache_savings REAL NOT NULL,
		cost_source TEXT NOT NULL,
		context_tier TEXT NOT NULL,
		price_sig TEXT NOT NULL,
		turns INTEGER NOT NULL,
		errors INTEGER NOT NULL,
		duration_ms INTEGER NOT NULL,
		busts INTEGER NOT NULL,
		idle_busts INTEGER NOT NULL,
		bust_cost REAL NOT NULL,
		best INTEGER NOT NULL,
		PRIMARY KEY (call_key, harness, source_id, session_key)
	);
	CREATE INDEX IF NOT EXISTS idx_calls_source ON calls(source_id);
	CREATE INDEX IF NOT EXISTS idx_calls_session_source ON calls(session_key, source_id);
	CREATE INDEX IF NOT EXISTS idx_calls_day ON calls(harness, day) WHERE best = 1;
	CREATE INDEX IF NOT EXISTS idx_calls_hour ON calls(harness, hour_key) WHERE best = 1;
	CREATE INDEX IF NOT EXISTS idx_calls_session ON calls(session_key, ms);
	CREATE TABLE IF NOT EXISTS runs (
		harness TEXT NOT NULL,
		run_key TEXT NOT NULL,
		source_id INTEGER NOT NULL,
		ms INTEGER NOT NULL,
		day TEXT NOT NULL,
		session_key TEXT NOT NULL,
		agent TEXT NOT NULL,
		failed INTEGER NOT NULL,
		PRIMARY KEY (harness, run_key, source_id)
	);
	CREATE INDEX IF NOT EXISTS idx_runs_source ON runs(source_id);
	CREATE INDEX IF NOT EXISTS idx_runs_day ON runs(harness, day);
	CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_key);
	CREATE TABLE IF NOT EXISTS links (
		harness TEXT NOT NULL,
		child TEXT NOT NULL,
		parent TEXT NOT NULL,
		PRIMARY KEY (harness, child)
	);
	CREATE TABLE IF NOT EXISTS ledgers (
		harness TEXT NOT NULL,
		session_id TEXT NOT NULL,
		source_id INTEGER NOT NULL,
		models TEXT NOT NULL,
		cwd TEXT NOT NULL,
		PRIMARY KEY (harness, session_id, source_id)
	);
	CREATE INDEX IF NOT EXISTS idx_ledgers_source ON ledgers(source_id);
	CREATE TABLE IF NOT EXISTS turns_daily (
		day TEXT NOT NULL,
		harness TEXT NOT NULL,
		model TEXT NOT NULL,
		provider TEXT NOT NULL,
		speed_tier TEXT NOT NULL,
		context_tier TEXT NOT NULL,
		cost_source TEXT NOT NULL,
		price_sig TEXT NOT NULL,
		turns INTEGER NOT NULL,
		uncached_input INTEGER NOT NULL,
		cached_input INTEGER NOT NULL,
		cache_write INTEGER NOT NULL,
		cache_write_1h INTEGER NOT NULL,
		output INTEGER NOT NULL,
		reasoning INTEGER NOT NULL,
		cost_input REAL NOT NULL,
		cost_output REAL NOT NULL,
		cost_cache_read REAL NOT NULL,
		cost_cache_write REAL NOT NULL,
		cost_total REAL NOT NULL,
		speed_premium REAL NOT NULL,
		cache_savings REAL NOT NULL,
		duration_ms INTEGER NOT NULL,
		timed_output INTEGER NOT NULL,
		errors INTEGER NOT NULL,
		busts INTEGER NOT NULL,
		idle_busts INTEGER NOT NULL,
		bust_cost REAL NOT NULL,
		unpriced_turns INTEGER NOT NULL,
		unpriced_tokens INTEGER NOT NULL,
		PRIMARY KEY (day, harness, model, provider, speed_tier, context_tier, cost_source, price_sig)
	);
	CREATE INDEX IF NOT EXISTS idx_turns_daily_day ON turns_daily(day);
	CREATE TABLE IF NOT EXISTS turns_hourly (
		hour_key TEXT NOT NULL,
		harness TEXT NOT NULL,
		model TEXT NOT NULL,
		provider TEXT NOT NULL,
		speed_tier TEXT NOT NULL,
		context_tier TEXT NOT NULL,
		cost_source TEXT NOT NULL,
		price_sig TEXT NOT NULL,
		turns INTEGER NOT NULL,
		uncached_input INTEGER NOT NULL,
		cached_input INTEGER NOT NULL,
		cache_write INTEGER NOT NULL,
		cache_write_1h INTEGER NOT NULL,
		output INTEGER NOT NULL,
		reasoning INTEGER NOT NULL,
		cost_input REAL NOT NULL,
		cost_output REAL NOT NULL,
		cost_cache_read REAL NOT NULL,
		cost_cache_write REAL NOT NULL,
		cost_total REAL NOT NULL,
		speed_premium REAL NOT NULL,
		cache_savings REAL NOT NULL,
		duration_ms INTEGER NOT NULL,
		timed_output INTEGER NOT NULL,
		errors INTEGER NOT NULL,
		unpriced_turns INTEGER NOT NULL,
		unpriced_tokens INTEGER NOT NULL,
		PRIMARY KEY (hour_key, harness, model, provider, speed_tier, context_tier, cost_source, price_sig)
	);
	CREATE TABLE IF NOT EXISTS session_days (
		day TEXT NOT NULL,
		hour_key TEXT NOT NULL,
		harness TEXT NOT NULL,
		session_key TEXT NOT NULL,
		project_id TEXT NOT NULL,
		active_ms INTEGER NOT NULL,
		PRIMARY KEY (day, hour_key, harness, session_key)
	);
	CREATE INDEX IF NOT EXISTS idx_session_days_hour ON session_days(hour_key);
	CREATE INDEX IF NOT EXISTS idx_session_days_session ON session_days(session_key);
	CREATE TABLE IF NOT EXISTS project_daily (
		day TEXT NOT NULL,
		harness TEXT NOT NULL,
		project_id TEXT NOT NULL,
		project_name TEXT NOT NULL,
		turns INTEGER NOT NULL,
		total_tokens INTEGER NOT NULL,
		cost_usd REAL NOT NULL,
		last_ms INTEGER NOT NULL,
		PRIMARY KEY (day, harness, project_id)
	);
	CREATE TABLE IF NOT EXISTS subagents_daily (
		day TEXT NOT NULL,
		harness TEXT NOT NULL,
		agent_name TEXT NOT NULL,
		runs INTEGER NOT NULL,
		turns INTEGER NOT NULL,
		total_tokens INTEGER NOT NULL,
		cost_usd REAL NOT NULL,
		failures INTEGER NOT NULL,
		PRIMARY KEY (day, harness, agent_name)
	);
`;
