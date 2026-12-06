/**
 * `AgentBackend.locate` on the Claude Code adapter, built as production builds it over a throwaway home: a terminal's
 * `claude` is found in the CLI's own register (`<configRoot>/sessions/<pid>.json`), written as the CLI writes it for
 * real processes the test starts, by the process group the terminal has in front: whether the job runs it as its
 * leader or a launcher started it as a child, and only while each process is the one its entry names.
 */

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { AgentBackend, Located } from "../../../contract";
import { execJob, groupOf, type Job, launchedJob } from "../../helpers/job";
import { ClaudeWorld } from "../conformance/world";
import { type StandInClaude, standInClaude, writeRegisterEntry } from "./register";

setDefaultTimeout(60_000);

/** The register is swept every 5 s, and watched once its folder exists; one read takes in every entry. */
const READ_WITHIN_MS = 12_000;

let world: ClaudeWorld | undefined;
const ends: (() => void)[] = [];

afterEach(async () => {
	for (const end of ends.splice(0)) end();
	await world?.backend.dispose();
	await world?.dispose();
	world = undefined;
});

async function located(backend: AgentBackend, group: number): Promise<Located> {
	return backend.locate?.({ group, cwd: "/Users/me/src", agent: "claude" });
}

async function until(done: () => Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + READ_WITHIN_MS;
	while (!(await done())) {
		if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
		await Bun.sleep(50);
	}
}

async function running(configDir: string, job: Job, sessionId: string): Promise<Job> {
	ends.push(job.end);
	await writeRegisterEntry(configDir, job.program, sessionId);
	return job;
}

test("a terminal's claude is located by its group, run as the job's leader or by a launcher, and an entry naming another process is not", async () => {
	world = await ClaudeWorld.create({ catalog: { emit: () => undefined } });
	const { backend } = world;
	const configDir = world.home.configDir;
	const reused: StandInClaude = await standInClaude(configDir, crypto.randomUUID(), {
		procStart: "Mon Jan  1 00:00:00 2001",
	});
	ends.push(reused.end);
	const direct = crypto.randomUUID();
	const leader = await running(configDir, await execJob(), direct);
	const launched = crypto.randomUUID();
	const wrapped = await running(configDir, await launchedJob(), launched);
	expect(wrapped.program).not.toBe(wrapped.group);

	const session = (sessionId: string) => ({ backend: "claude-code", sessionId });
	await until(async () => (await located(backend, leader.group)) !== undefined, "the register names it");
	expect(await located(backend, leader.group)).toEqual(session(direct));
	expect(await located(backend, wrapped.group)).toEqual(session(launched));
	expect(await located(backend, wrapped.program)).toBeUndefined();
	expect(await located(backend, await groupOf(reused.pid))).toBeUndefined();

	wrapped.end();
	await until(async () => (await located(backend, wrapped.group)) === undefined, "the launched claude is gone");
	expect(await located(backend, leader.group)).toEqual(session(direct));
});
