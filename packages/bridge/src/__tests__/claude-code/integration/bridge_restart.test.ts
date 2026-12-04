/**
 * Adapter README D32 on the real CLI: a bridge killed outright (SIGKILL, as a crash or the supervisor's last resort ends
 * it) leaves the CLI of a hosted session running under its holder, and the next bridge takes it over. The run goes on
 * where it was, under a new RunId carrying its prompt and its start, and finishes there; an ask pending when the bridge
 * died is raised again and answered once; a session at rest opens in the mode its CLI runs in. A CLI whose holder died
 * alone is ended before another re-runs its turn.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { holderDirs, stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import { readMeta } from "../../../backends/claude-code/holder/holders";
import { IDLE_GRACE_MS } from "../../../backends/claude-code/live/shutdown";
import type { Clock } from "../../../backends/claude-code/ports/time";
import type { AgentBackend, AgentEvent, SessionRef, SessionSnapshot } from "../../../contract";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { validReply } from "../../../contract/testing/example-replies";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import {
	type ScriptedAnthropic,
	type ScriptedTurn,
	serveScriptedAnthropic,
} from "../../helpers/scripted-anthropic-server";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { ManualClock } from "../live/helpers/manual-clock";
import { expectNoOrphans } from "../spike/rig/orphans";
import { processesOf } from "../spike/rig/processes";
import type { BridgeProcessConfig } from "./helpers/bridge-process";

expectNoOrphans();

const CLI_TEST_MS = 90_000;
const WAIT_MS = 20_000;
const BRIDGE_PROCESS = resolve(import.meta.dir, "helpers/bridge-process.ts");

interface World {
	readonly home: ClaudeHome;
	readonly server: ScriptedAnthropic;
	readonly env: Record<string, string>;
	readonly config: BridgeProcessConfig;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function world(turns: ScriptedTurn[]): World {
	const home = createClaudeHome();
	cleanups.push(() => home.cleanup());
	const server = serveScriptedAnthropic(turns);
	cleanups.push(() => server.stop());
	const env = claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl });
	const holders = testHolders(home.root);
	cleanups.push(async () => void (await stopHolders(holders.root)));
	const config = { cli: testClaudeBinary(), stateDir: join(home.root, "state"), holders, cwd: home.projectDir };
	return { home, server, env, config };
}

/** The bridge that dies: its backend in a process of its own (`helpers/bridge-process.ts`). */
class DyingBridge {
	private readonly lines: Record<string, unknown>[] = [];
	private readonly child: ChildProcessWithoutNullStreams;

	constructor(w: World) {
		this.child = spawn(process.execPath, [BRIDGE_PROCESS, JSON.stringify(w.config)], { env: w.env });
		cleanups.push(() => void this.child.kill("SIGKILL"));
		let partial = "";
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => {
			const parts = (partial + chunk).split("\n");
			partial = parts.pop() ?? "";
			for (const part of parts) this.lines.push(JSON.parse(part));
		});
	}

	async open(modes?: unknown): Promise<string> {
		this.send({ op: "open", ...(modes !== undefined && { modes }) });
		return String((await this.next((line) => line.opened !== undefined)).opened);
	}

	async prompt(text: string): Promise<string> {
		this.send({ op: "prompt", text });
		return String((await this.next((line) => line.prompted !== undefined)).prompted);
	}

	async mode(value: string): Promise<string> {
		this.send({ op: "mode", value });
		return String((await this.next((line) => line.moded !== undefined)).moded);
	}

	async saw(type: AgentEvent["type"]): Promise<void> {
		await this.next(
			(line) => typeof line.event === "object" && line.event !== null && Reflect.get(line.event, "type") === type,
		);
	}

	async sigkill(): Promise<void> {
		const exited = new Promise((resolve) => this.child.once("exit", resolve));
		this.child.kill("SIGKILL");
		await exited;
	}

	private send(command: unknown): void {
		this.child.stdin.write(`${JSON.stringify(command)}\n`);
	}

	private async next(match: (line: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
		const deadline = Date.now() + WAIT_MS;
		for (;;) {
			const found = this.lines.find(match);
			if (found !== undefined) return found;
			if (Date.now() > deadline)
				throw new Error(`the bridge process never said it; it said ${JSON.stringify(this.lines)}`);
			await Bun.sleep(25);
		}
	}
}

/** The bridge that takes over: a backend over the same state and holders, in the test's process. */
async function nextBridge(w: World, clock?: Clock): Promise<AgentBackend> {
	const sdk = isolatedClaudeSdk(w.env);
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: w.config.cli },
		env: w.env,
		stateDir: w.config.stateDir,
		holders: w.config.holders,
		clientApp: "broski/next-bridge",
		sdk,
		...(clock !== undefined && { clock }),
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	cleanups.push(() => backend.dispose());
	return backend;
}

async function reopen(backend: AgentBackend, sessionId: string) {
	const ref: SessionRef = { backend: "claude-code", sessionId };
	const recorder = new SessionRecorder(WAIT_MS);
	const opened = await backend.open({ kind: "existing", session: ref }, recorder);
	if (opened.status !== "accepted") throw new Error(`the session did not reopen: ${opened.rejection.message}`);
	return { opened, recorder };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function gone(...pids: number[]): Promise<void> {
	const deadline = Date.now() + WAIT_MS;
	while (pids.some(alive)) {
		if (Date.now() > deadline) throw new Error(`still running: ${pids.filter(alive).join(", ")}`);
		await Bun.sleep(20);
	}
}

/** A bridge SIGKILLed while its CLI naps in a 30 s tool, and the holder's and the CLI's pids its holder wrote. */
async function killedMidNap(
	w: World,
): Promise<{ readonly sessionId: string; readonly holderPid: number; readonly cliPid: number }> {
	const bridge = new DyingBridge(w);
	const sessionId = await bridge.open([{ axis: "permissions", value: "bypassPermissions" }]);
	await bridge.prompt("Do the slow thing.");
	await bridge.saw("tool_started");
	await Bun.sleep(500);
	const [dir] = holderDirs(w.config.holders.root);
	const meta = dir === undefined ? undefined : readMeta(dir);
	if (meta?.cliPid === undefined) throw new Error("the holder said nothing of its CLI");
	expect(meta.running).toBe(true);
	await bridge.sigkill();
	return { sessionId, holderPid: meta.pid, cliPid: meta.cliPid };
}

function napThenWake(gate: Promise<void>): ScriptedTurn[] {
	return [
		{ toolCalls: [{ name: "Bash", args: { command: "touch nap.txt && sleep 30", description: "nap" } }] },
		{ text: ["Picked it up again."], gate },
	];
}

async function rerunsTheTurn(w: World, sessionId: string, release: () => void): Promise<void> {
	const { opened, recorder } = await reopen(await nextBridge(w), sessionId);
	expect(processesOf(w.config.cli)).toHaveLength(1);
	const trigger =
		opened.snapshot.run?.trigger ??
		(await recorder.waitFor((records) => {
			const event = records.find((record) => record.event.type === "run_started")?.event;
			return event?.type === "run_started" ? event.trigger : undefined;
		}, "run_started"));
	expect(trigger).toBe("system");
	release();
	expect(await finished(recorder)).toMatchObject({ outcome: { kind: "completed" } });
	expect(JSON.stringify(recorder.items)).toContain("Picked it up again.");
	expect(w.server.mainRequests()).toHaveLength(2);
}

const permissionsOf = (snapshot: SessionSnapshot) => snapshot.modes.find((mode) => mode.axis === "permissions")?.value;

const finished = (recorder: SessionRecorder) =>
	recorder.waitFor((records) => records.find((record) => record.event.type === "run_finished")?.event, "run_finished");

describe("a bridge SIGKILLed while its session runs", () => {
	test(
		"at rest: the next bridge takes the CLI over and ends it after the idle grace, as a host nobody views",
		async () => {
			const w = world([{ text: ["Done."] }]);
			const bridge = new DyingBridge(w);
			await bridge.open();
			await bridge.prompt("Say done.");
			await bridge.saw("run_finished");
			await bridge.sigkill();
			expect(holderDirs(w.config.holders.root)).toHaveLength(1);

			const clock = new ManualClock();
			const backend = await nextBridge(w, clock);
			const ref: SessionRef = { backend: "claude-code", sessionId: crypto.randomUUID() };
			await backend.open({ kind: "existing", session: ref }, new SessionRecorder(WAIT_MS));
			clock.advance(IDLE_GRACE_MS);
			const deadline = Date.now() + WAIT_MS;
			while (holderDirs(w.config.holders.root).length > 0 && Date.now() < deadline) await Bun.sleep(50);
			expect(holderDirs(w.config.holders.root)).toEqual([]);
		},
		CLI_TEST_MS,
	);

	test(
		"leaves the run going mid-tool; the next bridge shows it under a new RunId with its prompt, and it finishes there",
		async () => {
			const w = world([
				{ toolCalls: [{ name: "Bash", args: { command: "sleep 2; echo slept", description: "nap" } }] },
				{ text: ["All done."] },
			]);
			const bridge = new DyingBridge(w);
			const sessionId = await bridge.open([{ axis: "permissions", value: "bypassPermissions" }]);
			const promptedAt = Date.now();
			const sent = await bridge.prompt("Do the slow thing.");
			await bridge.saw("tool_started");
			await Bun.sleep(300);
			await bridge.sigkill();
			const killedAt = Date.now();
			expect(holderDirs(w.config.holders.root)).toHaveLength(1);
			expect(processesOf(w.config.cli).length).toBeGreaterThan(0);

			const { opened, recorder } = await reopen(await nextBridge(w), sessionId);
			const run = opened.snapshot.run;
			if (run === undefined) throw new Error("the run did not survive the bridge");
			expect(run.trigger).toBe("system");
			expect(run.startedAt).toBeGreaterThanOrEqual(promptedAt);
			expect(run.startedAt).toBeLessThanOrEqual(killedAt);
			const prompt = run.items.find((item) => item.kind === "user_message");
			expect(prompt?.kind === "user_message" && [prompt.text, prompt.clientRequestId]).toEqual([
				"Do the slow thing.",
				sent,
			]);
			expect(run.items.some((item) => item.kind === "tool_call")).toBe(true);
			const ended = await finished(recorder);
			expect(ended).toMatchObject({ type: "run_finished", runId: run.runId, outcome: { kind: "completed" } });
			expect(w.server.mainRequests()).toHaveLength(2);
		},
		CLI_TEST_MS,
	);

	test(
		"with its holder killed too: the next bridge has the CLI re-run the interrupted turn, which finishes there",
		async () => {
			let release: () => void = () => undefined;
			const w = world(napThenWake(new Promise<void>((resolve) => (release = resolve))));
			const { sessionId, holderPid, cliPid } = await killedMidNap(w);
			for (const pid of [holderPid, cliPid]) process.kill(pid, "SIGKILL");
			await gone(holderPid, cliPid);
			await rerunsTheTurn(w, sessionId, release);
		},
		CLI_TEST_MS,
	);

	test(
		"with only its holder killed: the next bridge ends the CLI that outlived it before a new one re-runs the turn",
		async () => {
			let release: () => void = () => undefined;
			const w = world(napThenWake(new Promise<void>((resolve) => (release = resolve))));
			const { sessionId, holderPid, cliPid } = await killedMidNap(w);
			process.kill(holderPid, "SIGKILL");
			await gone(holderPid);
			expect(alive(cliPid)).toBe(true);
			await rerunsTheTurn(w, sessionId, release);
			expect(alive(cliPid)).toBe(false);
		},
		CLI_TEST_MS,
	);

	test(
		"at rest: the next bridge shows the session in the mode its CLI runs in, launched or changed since",
		async () => {
			const w = world([{ text: ["Done."] }, { text: ["Done too."] }]);
			const bypassed = new DyingBridge(w);
			const first = await bypassed.open([{ axis: "permissions", value: "bypassPermissions" }]);
			await bypassed.prompt("Say done.");
			await bypassed.saw("run_finished");
			await bypassed.sigkill();
			const changed = new DyingBridge(w);
			const second = await changed.open([{ axis: "permissions", value: "default" }]);
			await changed.prompt("Say done too.");
			await changed.saw("run_finished");
			expect(await changed.mode("acceptEdits")).toBe("accepted");
			await changed.sigkill();

			const backend = await nextBridge(w);
			expect(permissionsOf((await reopen(backend, first)).opened.snapshot)).toBe("bypassPermissions");
			expect(permissionsOf((await reopen(backend, second)).opened.snapshot)).toBe("acceptEdits");
		},
		CLI_TEST_MS,
	);

	test(
		"with an ask pending: the next bridge raises it again as the same question, and its answer is the only one",
		async () => {
			const w = world([
				{ toolCalls: [{ name: "Bash", args: { command: "touch answered.txt", description: "make a file" } }] },
				{ text: ["Made it."] },
			]);
			const bridge = new DyingBridge(w);
			const sessionId = await bridge.open([{ axis: "permissions", value: "default" }]);
			await bridge.prompt("Make the file.");
			await bridge.saw("interaction_requested");
			await bridge.sigkill();

			const { opened, recorder } = await reopen(await nextBridge(w), sessionId);
			const [pending, ...more] = opened.snapshot.interactions;
			if (pending === undefined) throw new Error("the ask did not survive the bridge");
			expect(more).toEqual([]);
			expect(pending.request.kind).toBe("tool_permission");
			expect(existsSync(join(w.home.projectDir, "answered.txt"))).toBe(false);
			const answered = await opened.session.control?.answer({ interactionId: pending.id, reply: validReply(pending) });
			expect(answered).toEqual({ status: "accepted" });
			expect(await finished(recorder)).toMatchObject({ outcome: { kind: "completed" } });
			expect(existsSync(join(w.home.projectDir, "answered.txt"))).toBe(true);
			expect(w.server.mainRequests()).toHaveLength(2);
		},
		CLI_TEST_MS,
	);
});
