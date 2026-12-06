/**
 * Adapter README D28: the CLI's register of running processes (`<configRoot>/sessions/<pid>.json`) is the one truth
 * about who else writes a session: a live entry holds it however quiet its transcript is, none leaves it to the bridge
 * however recent its writes, and the entry gives the session's status. The processes here are real ones the test
 * starts; the register files are written as the CLI writes them.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { type ProcessIdentity, processIdentities } from "../../../adapter-kit/process-identity";
import { CliProcesses } from "../../../backends/claude-code/terminal/cli-processes";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";
import { writeFixtureSession } from "../helpers/fixture-transcripts";
import { type StandInClaude, standInClaude, writeRegisterEntry } from "./register";
import { FAST_CLOCK, type TerminalRig, terminalRig } from "./rig";

let home: ClaudeHome | undefined;
let rig: TerminalRig | undefined;
const standIns: StandInClaude[] = [];

afterEach(async () => {
	await rig?.watch.dispose();
	for (const stand of standIns.splice(0)) stand.end();
	home?.cleanup();
	rig = undefined;
	home = undefined;
});

/** A session whose transcript nobody has written for a minute. */
function quietSession(claude: ClaudeHome): string {
	const sessionId = crypto.randomUUID();
	const path = writeFixtureSession(claude.configDir, { sessionId, cwd: claude.projectDir, prompts: ["hello"] });
	const minuteAgo = new Date(Date.now() - 60_000);
	utimesSync(path, minuteAgo, minuteAgo);
	return sessionId;
}

async function holding(claude: ClaudeHome, sessionId: string, fields: object = {}): Promise<StandInClaude> {
	const stand = await standInClaude(claude.configDir, sessionId, fields);
	standIns.push(stand);
	return stand;
}

async function deadPid(): Promise<number> {
	const child = Bun.spawn(["true"]);
	await child.exited;
	return child.pid;
}

async function until(done: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
		await Bun.sleep(20);
	}
}

describe("a session another process holds", () => {
	test("reads as writing while busy or waiting, as an idle terminal when idle, and as nobody's once gone", async () => {
		home = createClaudeHome();
		rig = terminalRig(home);
		const sessionId = quietSession(home);
		expect(await rig.watch.writing(sessionId)).toBe(false);
		expect(await rig.watch.hasIdleTerminal(sessionId)).toBe(false);

		const stand = await holding(home, sessionId, { status: "busy" });
		expect(await rig.watch.writing(sessionId)).toBe(true);
		expect(await rig.watch.hasIdleTerminal(sessionId)).toBe(false);

		await stand.write({ status: "idle" });
		expect(await rig.watch.writing(sessionId)).toBe(false);
		expect(await rig.watch.hasIdleTerminal(sessionId)).toBe(true);

		rig.hosted.add(sessionId);
		expect(await rig.watch.writing(sessionId)).toBe(false);
		expect(await rig.watch.hasIdleTerminal(sessionId)).toBe(false);
		rig.hosted.delete(sessionId);

		stand.end();
		expect(await rig.watch.writing(sessionId)).toBe(false);
		expect(await rig.watch.hasIdleTerminal(sessionId)).toBe(false);
	});

	test("an entry a dead process left, or one whose pid now names another process, holds nothing", async () => {
		home = createClaudeHome();
		rig = terminalRig(home);
		const sessionId = quietSession(home);

		await writeRegisterEntry(home.configDir, await deadPid(), sessionId, { procStart: undefined });
		expect(await rig.watch.writing(sessionId)).toBe(false);

		const reused = await holding(home, sessionId, { procStart: "Mon Jan  1 00:00:00 2001" });
		expect(await rig.watch.writing(sessionId)).toBe(false);
		await reused.write();
		expect(await rig.watch.writing(sessionId)).toBe(true);
	});

	test("an entry whose pid comes to name a later process, as a killed CLI's can, is never located and holds nothing", async () => {
		home = createClaudeHome();
		const sessionId = crypto.randomUUID();
		const stand = await holding(home, sessionId);
		const group = (await processIdentities([stand.pid]))?.get(stand.pid)?.group ?? 0;
		let later: ProcessIdentity | undefined;
		const processes = new CliProcesses(
			join(home.configDir, "sessions"),
			FAST_CLOCK,
			{ session: () => false, process: () => false },
			() => {},
			async (pids) => {
				const listed = await processIdentities(pids);
				return later === undefined ? listed : new Map([...(listed ?? [])].map(([pid, id]) => [pid, later ?? id]));
			},
		);
		expect(await processes.holder(sessionId)).toMatchObject({ pid: stand.pid });
		expect(await processes.locate(group)).toBe(sessionId);

		later = { group, start: "Tue Jan  2 00:00:00 2001" };
		expect(await processes.locate(group)).toBeUndefined();
		expect(await processes.holder(sessionId)).toBeUndefined();
		processes.dispose();
	});

	test("a register whose processes cannot be listed locates nothing for certain", async () => {
		home = createClaudeHome();
		const sessionId = crypto.randomUUID();
		const stand = await holding(home, sessionId);
		const group = (await processIdentities([stand.pid]))?.get(stand.pid)?.group ?? 0;
		let listing = true;
		const processes = new CliProcesses(
			join(home.configDir, "sessions"),
			FAST_CLOCK,
			{ session: () => false, process: () => false },
			() => {},
			async (pids) => (listing ? processIdentities(pids) : undefined),
		);
		expect(await processes.holder(sessionId)).toMatchObject({ pid: stand.pid });
		listing = false;
		expect(await processes.locate(group)).toBe("unknown");
		processes.dispose();
	});

	test("claude -p and an SDK app hold their sessions like a terminal, but only a process a person sits at is attended", async () => {
		home = createClaudeHome();
		const sessions = { repl: "cli", print: "sdk-cli", app: "sdk-ts", desktop: "claude-desktop" } as const;
		for (const [sessionId, entrypoint] of Object.entries(sessions)) await holding(home, sessionId, { entrypoint });
		const hosted = new Set<string>();
		const processes = new CliProcesses(
			join(home.configDir, "sessions"),
			FAST_CLOCK,
			{ session: (id) => hosted.has(id), process: () => false },
			() => {},
		);
		const attended = async (id: string) => (await processes.holder(id))?.attended;
		expect(await attended("repl")).toBe(true);
		expect(await attended("desktop")).toBe(true);
		expect(await attended("print")).toBe(false);
		expect(await attended("app")).toBe(false);
		hosted.add("app");
		expect(await processes.holder("app")).toBeUndefined();
		processes.dispose();
	});

	test("a CLI this bridge's holder runs is never another writer, whatever session its entry names (/clear)", async () => {
		home = createClaudeHome();
		const sessionId = crypto.randomUUID();
		const moved = await holding(home, sessionId);
		const own = new Set<number>();
		const processes = new CliProcesses(
			join(home.configDir, "sessions"),
			FAST_CLOCK,
			{ session: () => false, process: (pid) => own.has(pid) },
			() => {},
		);
		expect(await processes.holder(sessionId)).toMatchObject({ pid: moved.pid });
		own.add(moved.pid);
		expect(await processes.holder(sessionId)).toBeUndefined();
		processes.dispose();
	});

	test("its status is the session's row, and every change of it is announced", async () => {
		home = createClaudeHome();
		rig = terminalRig(home);
		const watch = rig.watch;
		const announced = rig.announced;
		const sessionId = quietSession(home);
		await watch.start();
		expect(watch.row(sessionId)).toBeUndefined();

		const stand = await holding(home, sessionId, { status: "busy" });
		await until(() => watch.row(sessionId)?.status === "running", "the run shows");
		expect(announced).toContain(sessionId);

		const before = announced.length;
		await stand.write({ status: "waiting" });
		await until(() => watch.row(sessionId)?.status === "waiting_for_user", "the wait shows");
		expect(announced.length).toBeGreaterThan(before);

		await stand.write({ status: "idle" });
		await until(() => watch.row(sessionId)?.status === "idle", "the idle shows");

		rig.hosted.add(sessionId);
		expect(watch.row(sessionId)).toBeUndefined();
		rig.hosted.delete(sessionId);

		const announcedBeforeExit = announced.length;
		stand.end();
		await until(() => watch.row(sessionId) === undefined, "the process to be gone from the row");
		expect(announced.length).toBeGreaterThan(announcedBeforeExit);
	});

	test("a process killed without removing its entry is seen gone by the sweep", async () => {
		home = createClaudeHome();
		rig = terminalRig(home);
		const watch = rig.watch;
		const sessionId = quietSession(home);
		await watch.start();
		const child = Bun.spawn(["sleep", "120"]);
		await writeRegisterEntry(home.configDir, child.pid, sessionId, { status: "busy" });
		await until(() => watch.row(sessionId)?.status === "running", "the run shows");

		child.kill("SIGKILL");
		await child.exited;
		await until(() => watch.row(sessionId) === undefined, "the sweep to see the process gone");
	});

	test("with no entry, a transcript written a moment ago is nobody's: its age decides nothing", async () => {
		home = createClaudeHome();
		rig = terminalRig(home);
		const sessionId = crypto.randomUUID();
		writeFixtureSession(home.configDir, { sessionId, cwd: home.projectDir, prompts: ["fresh"] });
		await rig.watch.start();
		expect(await rig.watch.writing(sessionId)).toBe(false);
		expect(rig.watch.row(sessionId)).toBeUndefined();
	});
});
