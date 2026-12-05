import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StatsTotals } from "../contract";
import { StatsEngine } from "../stats/engine";
import { StatsStore } from "../stats/store";
import { iso, piTurn, type StatsEnv, statsEnv, writeJsonl } from "./helpers/stats-env";

const envs: StatsEnv[] = [];
function env(): StatsEnv {
	const e = statsEnv();
	envs.push(e);
	return e;
}
afterEach(() => {
	while (envs.length) envs.pop()?.dispose();
});

function totals(engine: StatsEngine): Pick<StatsTotals, "turns" | "tokens" | "cost" | "sessions"> {
	const t = engine.summary({ range: "all" }).totals;
	return { turns: t.turns, tokens: t.tokens, cost: t.cost, sessions: t.sessions };
}

async function scanOnce(e: StatsEnv): Promise<ReturnType<typeof totals>> {
	const engine = new StatsEngine(e.paths, { disableRemotePricing: true });
	try {
		await engine.scan();
		return totals(engine);
	} finally {
		engine.dispose();
	}
}

function piSession(e: StatsEnv, name: string, id: string, start: number, turns: number): string {
	const path = join(e.paths.piSessionsDir, name);
	writeJsonl(path, [
		{ type: "session", id, cwd: e.root, timestamp: iso(start) },
		...Array.from({ length: turns }, (_, i) =>
			piTurn(start + (i + 1) * 1000, { input: 100 + i, output: 10, cacheRead: 5000, cost: { total: 0.01 } }),
		),
	]);
	return path;
}

describe("a call is counted once however often its source is read", () => {
	test("a session file rewritten in place (new inode, same calls) changes nothing", async () => {
		const e = env();
		const path = piSession(e, "a.jsonl", "pi-a", Date.now() - 60_000, 5);
		const engine = new StatsEngine(e.paths, { disableRemotePricing: true });
		try {
			await engine.scan();
			const before = totals(engine);
			const body = readFileSync(path, "utf8");
			writeFileSync(`${path}.tmp`, body);
			renameSync(`${path}.tmp`, path);
			await engine.scan();
			expect(totals(engine)).toEqual(before);
			expect(before.turns).toBe(5);
			const shorter = body.trimEnd().split("\n").slice(0, -1).join("\n");
			writeFileSync(`${path}.tmp`, `${shorter}\n`);
			renameSync(`${path}.tmp`, path);
			await engine.scan();
			expect(totals(engine).turns).toBe(4);
		} finally {
			engine.dispose();
		}
	});

	test("two engines on one ledger, one after the other and at once, count each call once", async () => {
		const e = env();
		piSession(e, "a.jsonl", "pi-a", Date.now() - 60_000, 4);
		piSession(e, "b.jsonl", "pi-b", Date.now() - 50_000, 3);
		const single = await scanOnce(e);
		const a = new StatsEngine(e.paths, { disableRemotePricing: true });
		const b = new StatsEngine(e.paths, { disableRemotePricing: true });
		try {
			await Promise.all([a.scan(), b.scan()]);
			await b.scan();
			expect(totals(a)).toEqual(single);
			expect(single.turns).toBe(7);
		} finally {
			a.dispose();
			b.dispose();
		}
	});

	test("a reader's version bump re-reads its sources without adding to them", async () => {
		const e = env();
		piSession(e, "a.jsonl", "pi-a", Date.now() - 60_000, 3);
		const first = await scanOnce(e);
		const store = new StatsStore(e.paths.dbPath);
		store.setMeta("parser:pi", "0");
		store.close();
		expect(await scanOnce(e)).toEqual(first);
	});

	test("a resumed Claude transcript that copies the original's replies counts them once", async () => {
		const e = env();
		const dir = join(e.paths.claudeDirs[0] as string, "proj");
		mkdirSync(dir, { recursive: true });
		const now = Date.now();
		const reply = (id: string, output: number) => ({
			type: "assistant",
			timestamp: iso(now),
			sessionId: "s",
			cwd: e.root,
			message: { id, model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: output } },
		});
		writeJsonl(join(dir, "s.jsonl"), [reply("m1", 100), reply("m2", 200)]);
		writeJsonl(join(dir, "t.jsonl"), [reply("m1", 100), reply("m2", 200), reply("m3", 300)]);
		const t = await scanOnce(e);
		expect(t.tokens.output).toBe(600);
		expect(t.turns).toBe(3);
	});

	test("pi's copy of an OpenCode session is OpenCode's, not pi's", async () => {
		const e = env();
		writeJsonl(join(e.paths.piSessionsDir, "imported.jsonl"), [
			{ type: "session", id: "imp", cwd: e.root, timestamp: iso(Date.now() - 10_000) },
			piTurn(Date.now() - 9_000, { input: 999, output: 99 }),
			{ type: "session_info", timestamp: iso(Date.now() - 8_000), name: "[opencode] refactor" },
			piTurn(Date.now() - 7_000, { input: 888, output: 88 }),
		]);
		expect((await scanOnce(e)).turns).toBe(0);
	});
});

describe("OpenCode", () => {
	function openDb(e: StatsEnv): Database {
		const db = new Database(join(e.paths.opencodeHome, "opencode.db"), { create: true });
		db.run(
			"CREATE TABLE IF NOT EXISTS session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, agent TEXT, time_created INTEGER, time_updated INTEGER)",
		);
		db.run(
			"CREATE TABLE IF NOT EXISTS session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		);
		return db;
	}
	const data = (created: number, output: number) =>
		JSON.stringify({
			time: { created },
			model: { providerID: "anthropic", id: "claude-opus-4-5" },
			tokens: { input: 10, output, reasoning: 0, cache: { read: 100, write: 0 } },
			cost: 0,
		});

	test("a row rewritten while its call streams counts at its final size, once", async () => {
		const e = env();
		const now = Date.now();
		const db = openDb(e);
		db.run("INSERT INTO session_v2 VALUES ('ses_1', NULL, ?, 'build', ?, ?)", [e.root, now, now]);
		db.run("INSERT INTO session_message VALUES ('msg_1', 'ses_1', 'assistant', ?, ?, ?)", [now, now, data(now, 50)]);
		const engine = new StatsEngine(e.paths, { disableRemotePricing: true });
		try {
			await engine.scan();
			expect(totals(engine).tokens.output).toBe(50);
			db.run("UPDATE session_message SET data = ?, time_updated = ? WHERE id = 'msg_1'", [data(now, 900), now + 5_000]);
			db.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'ses_1'", [now + 5_000]);
			await engine.scan();
			expect(totals(engine)).toMatchObject({ turns: 1, tokens: { output: 900 } });
		} finally {
			engine.dispose();
			db.close(false);
		}
	});

	test("a fork's copies of its parent's rows count once, in the parent, whichever tree is read again; the fork's if the parent's goes", async () => {
		const e = env();
		const t0 = Date.now() - 600_000;
		const db = openDb(e);
		db.run("INSERT INTO session_v2 VALUES ('ses_p', NULL, ?, 'build', ?, ?)", [e.root, t0 - 1000, t0]);
		db.run("INSERT INTO session_v2 VALUES ('ses_f', NULL, ?, 'build', ?, ?)", [e.root, t0, t0]);
		for (const [id, session] of [
			["msg_p", "ses_p"],
			["msg_f", "ses_f"],
		] as const) {
			db.run("INSERT INTO session_message VALUES (?, ?, 'assistant', ?, ?, ?)", [
				id,
				session,
				t0 - 500,
				t0,
				data(t0 - 500, 70),
			]);
		}
		const owner = () => {
			const store = new StatsStore(e.paths.dbPath);
			try {
				return store.db.query("SELECT session_key AS s FROM calls WHERE harness = 'opencode' AND best = 1").all();
			} finally {
				store.close();
			}
		};
		expect(await scanOnce(e)).toMatchObject({ turns: 1, sessions: 1, tokens: { output: 70 } });
		expect(owner()).toEqual([{ s: "opencode:ses_p" }]);
		for (const [i, session] of ["ses_f", "ses_p"].entries()) {
			db.run("UPDATE session_v2 SET time_updated = ? WHERE id = ?", [t0 + (i + 1) * 60_000, session]);
			expect(await scanOnce(e)).toMatchObject({ turns: 1, sessions: 1 });
			expect(owner()).toEqual([{ s: "opencode:ses_p" }]);
		}
		db.run("DELETE FROM session_message WHERE id = 'msg_p'");
		db.run("UPDATE session_v2 SET time_updated = ? WHERE id = 'ses_p'", [t0 + 180_000]);
		expect(await scanOnce(e)).toMatchObject({ turns: 1, tokens: { output: 70 } });
		expect(owner()).toEqual([{ s: "opencode:ses_f" }]);
		db.close(false);
	});

	test("1.x and 2.x tables mid-migration and the legacy JSON tree count each call once, 2.x winning a shared id", async () => {
		const e = env();
		const now = Date.now();
		const db = openDb(e);
		db.run(
			"CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER)",
		);
		db.run(
			"CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		);
		const v1 = (created: number, output: number) =>
			JSON.stringify({
				role: "assistant",
				time: { created },
				providerID: "anthropic",
				modelID: "claude-opus-4-5",
				tokens: { input: 10, output, reasoning: 0, cache: { read: 100, write: 0 } },
			});
		db.run("INSERT INTO session VALUES ('ses_1', NULL, ?, ?, ?)", [e.root, now - 5000, now]);
		db.run("INSERT INTO session_v2 VALUES ('ses_1', NULL, ?, 'build', ?, ?)", [e.root, now - 5000, now]);
		db.run("INSERT INTO message VALUES ('msg_a', 'ses_1', ?, ?, ?)", [now - 4000, now - 4000, v1(now - 4000, 40)]);
		db.run("INSERT INTO session_message VALUES ('msg_a', 'ses_1', 'assistant', ?, ?, ?)", [
			now - 4000,
			now,
			data(now - 4000, 45),
		]);
		db.run("INSERT INTO message VALUES ('msg_b', 'ses_1', ?, ?, ?)", [now - 3000, now - 3000, v1(now - 3000, 30)]);
		db.close(false);
		const legacy = join(e.paths.opencodeHome, "storage", "message", "ses_1");
		mkdirSync(legacy, { recursive: true });
		writeFileSync(join(legacy, "msg_b.json"), v1(now - 3000, 30));
		writeFileSync(join(legacy, "msg_old.json"), v1(now - 9000, 7));
		const v0 = join(e.paths.opencodeHome, "project", "work", "storage", "session", "message", "ses_0");
		mkdirSync(v0, { recursive: true });
		const assistant = { providerID: "anthropic", modelID: "claude-opus-4-5", path: { root: e.root } };
		writeFileSync(
			join(v0, "msg_v0.json"),
			JSON.stringify({
				role: "assistant",
				metadata: {
					time: { created: now - 20_000 },
					assistant: { ...assistant, tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } },
				},
			}),
		);
		const first = await scanOnce(e);
		expect(first).toMatchObject({ turns: 4, sessions: 2, tokens: { output: 45 + 30 + 7 + 3 } });
		expect(await scanOnce(e)).toEqual(first);
	});

	test("an unchanged legacy JSON tree is not read again", async () => {
		const e = env();
		const legacy = join(e.paths.opencodeHome, "storage", "message", "ses_l");
		mkdirSync(legacy, { recursive: true });
		const message = {
			role: "assistant",
			time: { created: Date.now() - 9000 },
			providerID: "anthropic",
			modelID: "claude-opus-4-5",
		};
		writeFileSync(join(legacy, "msg_l.json"), JSON.stringify({ ...message, tokens: { input: 10, output: 7 } }));
		const engine = new StatsEngine(e.paths, { disableRemotePricing: true });
		try {
			expect((await engine.scan()).changed).toBe(true);
			expect((await engine.scan()).changed).toBe(false);
			expect(totals(engine).tokens.output).toBe(7);
		} finally {
			engine.dispose();
		}
	});
});
