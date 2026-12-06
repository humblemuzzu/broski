/**
 * `AgentBackend.locate` on the Claude Code adapter, built as production builds it over a throwaway home: a terminal's
 * `claude` is found by its pid in the CLI's own register (`<configRoot>/sessions/<pid>.json`), written as the CLI
 * writes it for a real process the test starts, and only while that process is the one the entry names.
 */

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { AgentBackend, SessionRef } from "../../../contract";
import { ClaudeWorld } from "../conformance/world";
import { type StandInClaude, standInClaude } from "./register";

setDefaultTimeout(60_000);

/** The register is swept every 5 s, and watched once its folder exists; one read takes in every entry. */
const READ_WITHIN_MS = 12_000;

let world: ClaudeWorld | undefined;
const standIns: StandInClaude[] = [];

afterEach(async () => {
	for (const stand of standIns.splice(0)) stand.end();
	await world?.backend.dispose();
	await world?.dispose();
	world = undefined;
});

async function located(backend: AgentBackend, pid: number): Promise<SessionRef | undefined> {
	return backend.locate?.({ pid, cwd: "/Users/me/src", agent: "claude" });
}

async function until(done: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + READ_WITHIN_MS;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
		await Bun.sleep(50);
	}
}

test("a terminal's claude is located by its pid while it runs, and a pid whose entry names another process is not", async () => {
	world = await ClaudeWorld.create({ catalog: { emit: () => undefined } });
	const { backend } = world;
	const reused = await standInClaude(world.home.configDir, crypto.randomUUID(), {
		procStart: "Mon Jan  1 00:00:00 2001",
	});
	standIns.push(reused);
	const sessionId = crypto.randomUUID();
	const stand = await standInClaude(world.home.configDir, sessionId);
	standIns.push(stand);
	await until(async () => (await located(backend, stand.pid))?.sessionId === sessionId, "the register names it");
	expect(await located(backend, stand.pid)).toEqual({ backend: "claude-code", sessionId });
	expect(await located(backend, reused.pid)).toBeUndefined();

	stand.end();
	await until(async () => (await located(backend, stand.pid)) === undefined, "the entry is gone");
});
