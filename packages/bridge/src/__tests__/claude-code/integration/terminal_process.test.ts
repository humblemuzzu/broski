/**
 * Adapter README D28 through the assembled backend: a session a terminal `claude` holds, its transcript quiet for a
 * minute, opens watch-only and no second `claude` is started on it, and its row carries the status the CLI's register
 * gives it. Without a register entry the same session is resumed in a host of the bridge's own, over the real CLI
 * against a scripted endpoint.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import type { QueryParams } from "../../../backends/claude-code/ports";
import type { AgentBackend, CatalogEvent } from "../../../contract";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { writeFixtureSession } from "../helpers/fixture-transcripts";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";
import { standInClaude } from "../terminal/register";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const WAIT_MS = 15_000;
/** The register's slow sweep (`cli-processes.ts`): a change seen sooner came through its watch. */
const SWEEP_MS = 5_000;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface World {
	readonly home: ClaudeHome;
	readonly backend: AgentBackend;
	readonly catalog: CatalogRecorder;
	/** Every `claude` the backend started. */
	readonly started: QueryParams[];
	readonly sessionId: string;
}

async function world(): Promise<World> {
	const home = createClaudeHome();
	cleanups.push(() => home.cleanup());
	const sessionId = crypto.randomUUID();
	const path = writeFixtureSession(home.configDir, { sessionId, cwd: home.projectDir, prompts: ["hello"] });
	const minuteAgo = new Date(Date.now() - 60_000);
	utimesSync(path, minuteAgo, minuteAgo);
	const server = serveScriptedAnthropic([{ text: ["resumed"] }]);
	cleanups.push(() => server.stop());
	const env = claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl });
	const sdk = isolatedClaudeSdk(env);
	const started: QueryParams[] = [];
	const catalog = new CatalogRecorder(WAIT_MS);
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
	})({ catalog });
	cleanups.push(() => backend.dispose());
	return { home, backend, catalog, started, sessionId };
}

/** A process standing in for the terminal `claude`, and its register entry as the CLI writes it. */
async function terminalClaude(w: World, status: string): Promise<(status: string) => Promise<void>> {
	const stand = await standInClaude(w.home.configDir, w.sessionId, { cwd: w.home.projectDir, status });
	cleanups.push(() => stand.end());
	return (now) => stand.write({ cwd: w.home.projectDir, status: now });
}

function rowOf(w: World, status: string) {
	return (events: readonly CatalogEvent[]) =>
		events.find(
			(event) =>
				event.type === "session_updated" &&
				event.summary.session.sessionId === w.sessionId &&
				event.summary.status === status,
		);
}

describe("a session a terminal claude holds", () => {
	test(
		"opens watch-only while busy, promotes to controllable as soon as the terminal goes idle, and lists with the terminal's status",
		async () => {
			const w = await world();
			const setStatus = await terminalClaude(w, "busy");
			const ref = { backend: "claude-code" as const, sessionId: w.sessionId };
			const recorder = new SessionRecorder(WAIT_MS);

			const opened = await w.backend.open({ kind: "existing", session: ref }, recorder);
			expect(opened.status).toBe("accepted");
			if (opened.status !== "accepted") return;
			expect(opened.session.control).toBeUndefined();
			expect(w.started).toEqual([]);

			const got = await w.backend.getSession(ref);
			expect(got.status === "accepted" && got.summary.status).toBe("running");
			const changedAt = Date.now();
			await setStatus("waiting");
			await w.catalog.waitFor(rowOf(w, "waiting_for_user"), "the row to wait for the user");
			expect(Date.now() - changedAt).toBeLessThan(SWEEP_MS);
			await setStatus("idle");
			await w.catalog.waitFor(rowOf(w, "idle"), "the row to go idle");
			await recorder.waitFor(
				(records) => records.find((record) => record.event.type === "session_replaced"),
				"promotion to controllable",
			);
			expect(opened.session.control).toBeDefined();
			expect(w.started).toEqual([]);
			await opened.session.close();
		},
		CLI_TEST_MS,
	);

	test(
		"an idle terminal session opens controllable right away without spawning claude until the phone acts",
		async () => {
			const w = await world();
			await terminalClaude(w, "idle");
			const ref = { backend: "claude-code" as const, sessionId: w.sessionId };
			const recorder = new SessionRecorder(WAIT_MS);

			const opened = await w.backend.open({ kind: "existing", session: ref }, recorder);
			expect(opened.status).toBe("accepted");
			if (opened.status !== "accepted") return;
			expect(opened.session.control).toBeDefined();
			expect(w.started).toEqual([]);

			const prompt = await opened.session.control?.prompt({
				clientRequestId: crypto.randomUUID(),
				mode: "start",
				text: "continue from phone",
				attachments: [],
			});
			expect(prompt).toEqual({ status: "accepted", disposition: "started" });
			expect(w.started).toHaveLength(1);
			await recorder.waitFor(
				(records) => records.find((record) => record.event.type === "run_finished"),
				"resumed turn to finish",
			);
			await opened.session.close();
		},
		CLI_TEST_MS,
	);

	test(
		"a newly created session serves getSession and listCommands before its first turn writes a file",
		async () => {
			const w = await world();
			const recorder = new SessionRecorder(WAIT_MS);
			const opened = await w.backend.open({ kind: "new", options: { cwd: w.home.projectDir } }, recorder);
			expect(opened.status).toBe("accepted");
			if (opened.status !== "accepted") return;
			const got = await w.backend.getSession(opened.session.session);
			expect(got.status).toBe("accepted");
			if (got.status === "accepted") expect(got.summary.cwd).toBe(w.home.projectDir);
			const commands = await w.backend.listCommands({ session: opened.session.session });
			expect(commands.status).toBe("accepted");
			await opened.session.close();
		},
		CLI_TEST_MS,
	);

	test(
		"with no terminal in the register, the quiet session is resumed in the bridge's own host",
		async () => {
			const w = await world();
			const ref = { backend: "claude-code" as const, sessionId: w.sessionId };
			const opened = await w.backend.open({ kind: "existing", session: ref }, new SessionRecorder(WAIT_MS));
			expect(opened.status).toBe("accepted");
			if (opened.status !== "accepted") return;
			expect(opened.session.control).toBeDefined();
			expect(w.started).toHaveLength(1);
			const got = await w.backend.getSession(ref);
			expect(got.status === "accepted" && got.summary.status).not.toBe("running");
			await opened.session.close();
		},
		CLI_TEST_MS,
	);
});
