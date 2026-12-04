/**
 * The opt-in gate of every test that starts the real `agy`, and the isolated profile the wire tap runs it in.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirectory } from "../helpers/workspace-rig";
import { gated, gateOf } from "./live/gate";
import { agyLogs, agyProfile, madeProfile, tappedArgs } from "./live/profile";

const PID_LINE = "I1127 13:36:00.104412      1 server.go:1122] Starting language server process with pid";

const profiles = tempDirectory("broski-live-gate-");

afterAll(() => rmSync(profiles, { recursive: true, force: true }));

describe("the live gate", () => {
	test("starts agy only when opted in, and names why it does not", () => {
		expect(gateOf("BROSKI_TEST_AGY", {})).toEqual({ runs: false, why: "opt-in: BROSKI_TEST_AGY=1" });
		expect(gateOf("BROSKI_TEST_AGY", { BROSKI_TEST_AGY: "0" })).toEqual({
			runs: false,
			why: "opt-in: BROSKI_TEST_AGY=1",
		});
		expect(gateOf("BROSKI_TEST_AGY", { BROSKI_TEST_AGY: "1" })).toEqual({ runs: true, why: "" });
		expect(gateOf("BROSKI_AGY_RECORD", { BROSKI_AGY_RECORD: "1" })).toEqual({ runs: true, why: "" });
		expect(gated("the suite", { runs: false, why: "opt-in: BROSKI_TEST_AGY=1" })).toBe(
			"the suite (skipped: opt-in: BROSKI_TEST_AGY=1)",
		);
	});

	test("agy acp runs in the profile, its app data dir relative; conversations clean and --version pass; nothing else", () => {
		const profile = agyProfile("/tmp/live/profile");
		expect(tappedArgs(["acp", "--process-per-session"], profile)).toEqual([
			"acp",
			"--process-per-session",
			"--gemini-dir",
			"/tmp/live/profile/.gemini",
			"--app-data-dir",
			"antigravity-cli",
		]);
		expect(tappedArgs(["conversations", "clean", "--yes", "sess_1"], profile)).toEqual([
			"conversations",
			"clean",
			"--yes",
			"sess_1",
		]);
		expect(tappedArgs(["--version"], profile)).toEqual(["--version"]);
		expect(() => tappedArgs(["-p", "hello"], profile)).toThrow(
			"only as `agy acp`, `agy conversations clean`, or `agy --version`",
		);
		expect(profile.presenceDir).toBe("/tmp/live/profile/.gemini/antigravity-cli/presence");
	});

	test("reads agy's logs in the profile and resolves each log's pid from its first line or filename", () => {
		const profile = madeProfile(join(profiles, crypto.randomUUID()));
		const dir = join(profile.appDataDir, "log");
		mkdirSync(dir);
		writeFileSync(join(dir, "acp-worker-20261127_133600-7.log"), "worker started\n");
		writeFileSync(join(dir, "cli-20261127_133600.log"), `${PID_LINE} 4242\n`);
		expect(agyLogs(profile).map(({ name, pid }) => [name, pid])).toEqual(
			expect.arrayContaining([
				["acp-worker-20261127_133600-7.log", 7],
				["cli-20261127_133600.log", 4242],
			]),
		);
	});
});
