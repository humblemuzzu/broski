/**
 * Adapter README D9 on the real CLI: hosts declare `perTaskStopAffordance`, so a Stop ends the turn and its run and
 * spares a background agent, whose child session keeps its run; the agent is stopped from its own row
 * (`SessionControl.stopTask`), and the CLI's turn that follows is a run of its own. A Stop once the answer is over
 * ends the run the agent alone held open, and "Deny and stop" spares the agent as Stop does. A Stop's interrupt resets
 * the CLI's state without an `idle`, so the turn the agent's end wakes says `running` again: it starts a run of its own
 * from there (D8), as the frames each test reads show.
 */

import { expect, test } from "bun:test";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import type { AgentBackend, Interaction, InteractionReply, OpenTarget, RunId } from "../../../contract";
import { CatalogRecorder, LiveSession, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { type ScriptedTurn, serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { tappedSdk, wakeUpOf } from "../helpers/frame-tap";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const WAIT_MS = 20_000;
const words = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i} `);
const SLOW_AGENT: ScriptedTurn = { text: words("a", 80), delayMs: 60 };
const AGENT_CALL = {
	description: "Survey the repo",
	prompt: "Read README.md",
	subagent_type: "general-purpose",
	run_in_background: true,
};

async function world(
	answer: ScriptedTurn,
	agent: ScriptedTurn,
	wakeUp: string,
): Promise<{ backend: AgentBackend; cwd: string; frames: SDKMessage[]; cleanup: () => Promise<void> }> {
	const home = createClaudeHome();
	const turns: ScriptedTurn[] = [{ toolCalls: [{ name: "Agent", args: AGENT_CALL }] }, answer, { text: [wakeUp] }];
	const subagent: ScriptedTurn[] = [{ toolCalls: [{ name: "Read", args: { file_path: "README.md" } }] }, agent];
	const server = serveScriptedAnthropic(turns, { sideRequests: { subagent } });
	const env = claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl });
	const holders = testHolders(home.root);
	const frames: SDKMessage[] = [];
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: testClaudeBinary() },
		env,
		stateDir: join(home.root, "broski-state"),
		holders,
		clientApp: "broski/test",
		sdk: tappedSdk(isolatedClaudeSdk(env), frames),
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	const cleanup = async () => {
		await backend.dispose();
		await stopHolders(holders.root);
		const escapes = server.escapes();
		server.stop();
		home.cleanup();
		expect(escapes).toEqual([]);
	};
	return { backend, cwd: home.projectDir, frames, cleanup };
}

async function open(backend: AgentBackend, target: OpenTarget): Promise<LiveSession> {
	const recorder = new SessionRecorder(WAIT_MS);
	const opened = await backend.open(target, recorder);
	if (opened.status === "rejected") throw new Error(`open was rejected: ${opened.rejection.message}`);
	return new LiveSession(opened.session, opened.snapshot, recorder, backend.traits);
}

test.concurrent(
	"Stop ends the run and spares a background agent, which stops from its own row",
	async () => {
		const talk = { text: words("m", 40), delayMs: 60 };
		const { backend, cwd, cleanup } = await world(talk, SLOW_AGENT, "The survey was stopped.");
		try {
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
			await Bun.sleep(400);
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
		} finally {
			await cleanup();
		}
	},
	CLI_TEST_MS,
);

test.concurrent(
	"Stop after the answer ends the run a background agent held open; the agent runs on and its wake-up is a run of its own",
	async () => {
		const agentWork = { text: words("a", 24), delayMs: 80 };
		const { backend, cwd, frames, cleanup } = await world({ text: ["Launched."] }, agentWork, "The survey is in.");
		try {
			const modes = [{ axis: "permissions", value: "bypassPermissions" }];
			const live = await open(backend, { kind: "new", options: { cwd, modes } });
			expect((await live.prompt("Survey in the background.")).status).toBe("accepted");
			const listed = await live.waitFor("background_tasks_changed", (event) => event.tasks.length === 1);
			const [agent] = listed.tasks;
			if (agent?.childSession === undefined) throw new Error("the background agent names no child session");
			const child = await open(backend, { kind: "existing", session: agent.childSession });
			await live.waitFor("usage_updated");
			await Bun.sleep(250);
			const heldRun = live.reduced().run?.runId;
			if (heldRun === undefined) throw new Error("the run ended with its answer");

			const mark = live.recorder.items.length;
			expect((await live.control.abort()).status).toBe("accepted");
			const finished = await live.waitFor("run_finished", (event) => event.runId === heldRun, mark);
			expect(finished.outcome).toEqual({ kind: "aborted" });
			expect(live.reduced().backgroundTasks.map((task) => task.id)).toEqual([agent.id]);
			expect(child.reduced().run).toBeDefined();

			await agentEndsAndWakes(live, mark, heldRun, "The survey is in.", frames);

			expect((await child.waitFor("run_finished")).outcome).toEqual({ kind: "completed" });
			live.assertSettled();
		} finally {
			await cleanup();
		}
	},
	CLI_TEST_MS,
);

/**
 * The agent the Stop of `stopped` spared ends on its own, and the turn it wakes is a run of its own, completed. The Stop's
 * interrupt reset the CLI's state without an `idle`, so the CLI says `running` again before that turn's `init`.
 */
async function agentEndsAndWakes(
	live: LiveSession,
	mark: number,
	stopped: RunId,
	wakeUp: string,
	frames: readonly SDKMessage[],
): Promise<void> {
	const woke = await live.waitFor("run_started", (event) => event.runId !== stopped, mark);
	expect(woke.trigger).toBe("system");
	const wokeEnd = await live.waitFor("run_finished", (event) => event.runId === woke.runId, mark);
	expect(wokeEnd.outcome).toEqual({ kind: "completed" });
	expect(live.reduced().backgroundTasks).toEqual([]);
	const ended = await live.waitFor("activity", (event) => event.activity.kind === "agent", mark);
	expect(ended.activity.status).toBe("completed");
	expect(JSON.stringify(live.events().slice(mark))).toContain(wakeUp);
	expect(wakeUpOf(frames)).toEqual({ opener: "session_state_changed", states: ["running", "idle"] });
}

const permission = (optionId: string): InteractionReply => ({ kind: "tool_permission", optionId, grantIds: [] });

/** Allows every ask that comes before the one for `tool`, which it returns unanswered. */
async function askFor(live: LiveSession, tool: string): Promise<Interaction> {
	for (let after = 0; ; after = live.recorder.items.length) {
		const { interaction } = await live.waitFor("interaction_requested", () => true, after);
		if (interaction.origin?.toolName === tool) return interaction;
		const reply = permission("allow_once");
		expect(await live.control.answer({ interactionId: interaction.id, reply })).toEqual({ status: "accepted" });
	}
}

test.concurrent(
	"Deny and stop while a background agent runs ends the run aborted and spares the agent, as Stop does",
	async () => {
		const write = { toolCalls: [{ name: "Write", args: { file_path: "notes.txt", content: "x\n" } }] };
		const agentWork = { text: words("a", 24), delayMs: 80 };
		const { backend, cwd, frames, cleanup } = await world(write, agentWork, "The survey is in.");
		try {
			const live = await open(backend, { kind: "new", options: { cwd } });
			expect((await live.prompt("Survey in the background, then write.")).status).toBe("accepted");
			const ask = await askFor(live, "Write");
			const [agent] = live.reduced().backgroundTasks;
			if (agent === undefined) throw new Error("no background agent is listed");
			const askedRun = live.reduced().run?.runId;
			if (askedRun === undefined) throw new Error("no run is active");

			const mark = live.recorder.items.length;
			const reply = permission("deny_stop");
			expect(await live.control.answer({ interactionId: ask.id, reply })).toEqual({ status: "accepted" });
			const finished = await live.waitFor("run_finished", (event) => event.runId === askedRun, mark);
			expect(finished.outcome).toEqual({ kind: "aborted" });
			expect(live.reduced().backgroundTasks.map((task) => task.id)).toEqual([agent.id]);
			await agentEndsAndWakes(live, mark, askedRun, "The survey is in.", frames);
			live.assertSettled();
		} finally {
			await cleanup();
		}
	},
	CLI_TEST_MS,
);
