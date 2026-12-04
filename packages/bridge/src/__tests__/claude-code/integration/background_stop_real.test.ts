/**
 * Adapter README D9 on the real CLI: hosts declare `perTaskStopAffordance`, so a Stop ends the turn and its run and
 * spares a background agent, whose child session keeps its run; the agent is stopped from its own row
 * (`SessionControl.stopTask`), and the CLI's turn that follows is a run of its own.
 */

import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import type { AgentBackend, OpenTarget } from "../../../contract";
import { CatalogRecorder, LiveSession, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { type ScriptedTurn, serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const WAIT_MS = 20_000;
const SLOW_AGENT: ScriptedTurn = { text: Array.from({ length: 200 }, (_, i) => `a${i} `), delayMs: 100 };
const AGENT_CALL = {
	description: "Survey the repo",
	prompt: "Read README.md",
	subagent_type: "general-purpose",
	run_in_background: true,
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function world(): Promise<{ backend: AgentBackend; cwd: string }> {
	const home = createClaudeHome();
	const turns: ScriptedTurn[] = [
		{ toolCalls: [{ name: "Agent", args: AGENT_CALL }] },
		{ text: Array.from({ length: 60 }, (_, i) => `m${i} `), delayMs: 100 },
		{ text: ["The survey was stopped."] },
	];
	const subagent: ScriptedTurn[] = [{ toolCalls: [{ name: "Read", args: { file_path: "README.md" } }] }, SLOW_AGENT];
	const server = serveScriptedAnthropic(turns, { sideRequests: { subagent } });
	const env = claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl });
	const holders = testHolders(home.root);
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: testClaudeBinary() },
		env,
		stateDir: join(home.root, "broski-state"),
		holders,
		clientApp: "broski/test",
		sdk: isolatedClaudeSdk(env),
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	cleanups.push(async () => {
		await backend.dispose();
		await stopHolders(holders.root);
		const escapes = server.escapes();
		server.stop();
		home.cleanup();
		expect(escapes).toEqual([]);
	});
	return { backend, cwd: home.projectDir };
}

async function open(backend: AgentBackend, target: OpenTarget): Promise<LiveSession> {
	const recorder = new SessionRecorder(WAIT_MS);
	const opened = await backend.open(target, recorder);
	if (opened.status === "rejected") throw new Error(`open was rejected: ${opened.rejection.message}`);
	return new LiveSession(opened.session, opened.snapshot, recorder, backend.traits);
}

test(
	"Stop ends the run and spares a background agent, which stops from its own row",
	async () => {
		const { backend, cwd } = await world();
		const modes = [{ axis: "permissions", value: "bypassPermissions" }];
		const live = await open(backend, { kind: "new", options: { cwd, modes } });
		expect((await live.prompt("Survey in the background, then talk.")).status).toBe("accepted");
		const listed = await live.waitFor("background_tasks_changed", (event) => event.tasks.length === 1);
		const [agent] = listed.tasks;
		if (agent?.childSession === undefined) throw new Error("the background agent names no child session");
		const child = await open(backend, { kind: "existing", session: agent.childSession });
		await child.waitFor("run_started");
		await live.waitFor("block_delta");
		const stoppedRun = live.reduced().run?.runId;
		expect((await live.control.abort()).status).toBe("accepted");
		const finished = await live.waitFor("run_finished", (event) => event.runId === stoppedRun);
		expect(finished.outcome).toEqual({ kind: "aborted" });
		await Bun.sleep(1_000);
		expect(live.reduced().backgroundTasks.map((task) => task.id)).toEqual([agent.id]);
		expect(child.reduced().run).toBeDefined();

		const mark = live.recorder.items.length;
		expect(await live.control.stopTask?.(agent.id)).toEqual({ status: "accepted" });
		await live.waitFor("background_tasks_changed", (event) => event.tasks.length === 0, mark);
		const ended = await live.waitFor("activity", (event) => event.activity.kind === "agent", mark);
		expect(ended.activity.status).toBe("stopped");
		expect((await child.waitFor("run_finished")).outcome).toEqual({ kind: "aborted" });
		const woke = await live.runAfter(mark);
		expect(woke.outcome).toEqual({ kind: "completed" });
		expect(JSON.stringify(live.events().slice(mark))).toContain("The survey was stopped.");
		live.assertSettled();
	},
	CLI_TEST_MS,
);
