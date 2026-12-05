/**
 * Adapter README D28 on the real CLI: every kind of process that writes a session (a terminal REPL, `claude -p`, an SDK
 * app) keeps a register entry (`<configRoot>/sessions/<pid>.json`) with its entrypoint and a status that follows its
 * turn, and while it runs a turn the phone opens the session watch-only and starts no `claude` of its own, however long
 * ago the transcript was last written. Each writer here is held mid-turn at its API request.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import type { QueryParams } from "../../../backends/claude-code/ports";
import { createInbox } from "../../../backends/claude-code/process/inbox";
import type { AgentBackend } from "../../../contract";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { type ScriptedAnthropic, serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { type RegisterEntry, registerEntryOf, startRepl } from "../helpers/terminal-repl";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const WAIT_MS = 20_000;
const NO_HOOKS = JSON.stringify({ disableAllHooks: true });

interface Writer {
	/** Ends the writer whatever it is doing. */
	stop(): Promise<void>;
}

interface World {
	readonly home: ClaudeHome;
	readonly server: ScriptedAnthropic;
	readonly env: Record<string, string>;
	readonly backend: AgentBackend;
	/** Every `claude` the backend started. */
	readonly started: QueryParams[];
	readonly release: () => void;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function world(): Promise<World> {
	const home = createClaudeHome();
	cleanups.push(() => home.cleanup());
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const server = serveScriptedAnthropic([{ text: ["held"], gate }]);
	cleanups.push(() => server.stop());
	cleanups.push(() => release());
	const env = {
		...claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl }),
		CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
	};
	const sdk = isolatedClaudeSdk(env);
	const started: QueryParams[] = [];
	const holders = testHolders(home.root);
	cleanups.push(async () => void (await stopHolders(holders.root)));
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: testClaudeBinary() },
		env,
		stateDir: join(home.root, "broski-state"),
		holders,
		clientApp: "broski/test",
		sdk: {
			...sdk,
			query: (params) => {
				started.push(params);
				return sdk.query(params);
			},
		},
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	cleanups.push(() => backend.dispose());
	return { home, server, env, backend, started, release };
}

async function terminalRepl(w: World, sessionId: string): Promise<Writer> {
	const { configDir, projectDir } = w.home;
	const options = { cliPath: testClaudeBinary(), configDir, projectDir, env: w.env, sessionId };
	const repl = await startRepl({ ...options, extraArgs: ["--settings", NO_HOOKS] });
	await repl.send("hello");
	return repl;
}

function printRun(w: World, sessionId: string): Writer {
	const args = [testClaudeBinary(), "-p", "--session-id", sessionId, "--settings", NO_HOOKS, "hello"];
	const run = Bun.spawn(args, { cwd: w.home.projectDir, env: w.env, stdout: "ignore", stderr: "ignore" });
	return {
		stop: async () => {
			run.kill();
			await run.exited;
		},
	};
}

function sdkApp(w: World, sessionId: string): Writer {
	const inbox = createInbox();
	const app = query({
		prompt: inbox.iterable,
		options: { cwd: w.home.projectDir, env: w.env, pathToClaudeCodeExecutable: testClaudeBinary(), sessionId },
	});
	inbox.push({ type: "user", message: { role: "user", content: "hello" }, parent_tool_use_id: null });
	const drained = (async () => {
		for await (const _frame of app);
	})().catch(() => undefined);
	return {
		stop: async () => {
			inbox.end();
			app.close();
			await drained;
		},
	};
}

function entryOf(w: World, sessionId: string): RegisterEntry | undefined {
	return registerEntryOf(w.home.configDir, sessionId);
}

function transcriptOf(w: World, sessionId: string): string | undefined {
	const projects = join(w.home.configDir, "projects");
	if (!existsSync(projects)) return undefined;
	for (const dir of readdirSync(projects)) {
		const path = join(projects, dir, `${sessionId}.jsonl`);
		if (existsSync(path)) return path;
	}
	return undefined;
}

async function until(done: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + WAIT_MS;
	while (!done()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(50);
	}
}

const WRITERS = [
	["a terminal REPL", "cli", terminalRepl],
	["claude -p", "sdk-cli", printRun],
	["an SDK app", "sdk-ts", sdkApp],
] as const;

describe("a session another process writes, by every kind of writer", () => {
	test.each(WRITERS)(
		"%s keeps a busy register entry while it runs, and the phone watches its session, never resuming it",
		async (_kind, entrypoint, start) => {
			const w = await world();
			const sessionId = crypto.randomUUID();
			const writer = await start(w, sessionId);
			cleanups.push(() => writer.stop());
			await until(() => w.server.mainRequests().length === 1, "the writer's request to the model");
			expect(entryOf(w, sessionId)).toMatchObject({ entrypoint, status: "busy" });
			await until(() => transcriptOf(w, sessionId) !== undefined, "the writer's transcript");
			const transcript = transcriptOf(w, sessionId) ?? "";
			const hourAgo = new Date(Date.now() - 3_600_000);
			utimesSync(transcript, hourAgo, hourAgo);

			const ref = { backend: "claude-code" as const, sessionId };
			const opened = await w.backend.open({ kind: "existing", session: ref }, new SessionRecorder(WAIT_MS));
			expect(opened.status).toBe("accepted");
			if (opened.status !== "accepted") return;
			expect(opened.session.control).toBeUndefined();
			expect(w.started.filter((params) => params.options.resume === sessionId)).toEqual([]);
			await opened.session.close();

			w.release();
			await until(() => entryOf(w, sessionId)?.status !== "busy", "the writer's turn to end");
			expect(w.server.escapes()).toEqual([]);
		},
		CLI_TEST_MS,
	);
});
