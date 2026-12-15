/**
 * Adapter README D32: a session whose holder is stopping its CLI when a bridge opens it is waited for, so no second CLI
 * starts beside the one still on the session, and is started anew once the holder has gone; one still stopping past
 * the longest stop is refused `busy`. The holder that goes is the real one, run from source, its CLI a stand-in that
 * outlasts its stdin's end and SIGTERM, so the holder's ladder keeps it stopping until SIGKILL; the one that never goes
 * is a stand-in socket that answers every bridge `stopping`, as a holder whose CLI never exits would.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { holderDirs, stopHolders } from "../../../adapter-kit/holder/holders";
import { HolderLink, type HolderSetup } from "../../../adapter-kit/holder/link";
import { controlLine, metaOf, socketOf } from "../../../adapter-kit/holder/protocol";
import { STOP_BUDGET_MS } from "../../../adapter-kit/stdio-child";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import { HOLDER_VERSION } from "../../../backends/claude-code/holder/protocol";
import type { SessionId } from "../../../contract";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { fakeClaudeSdk } from "../helpers/fake-claude-sdk";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";

expectNoOrphans();

const WAIT_MS = 10_000;
const STUBBORN_CLI = `
process.on("SIGTERM", () => {});
process.stdin.on("end", () => require("node:fs").writeFileSync(process.env.STDIN_ENDED, ""));
process.stdin.resume();
setInterval(() => {}, 1000);
`;

function createScope() {
	const cleanups: (() => Promise<void> | void)[] = [];
	const home = createClaudeHome({ git: false });
	cleanups.push(() => home.cleanup());
	const holders = testHolders(home.root);
	cleanups.push(async () => void (await stopHolders(holders.root)));
	return {
		home,
		holders,
		sessionId: crypto.randomUUID(),
		addCleanup: (fn: () => Promise<void> | void) => cleanups.push(fn),
		dispose: async () => {
			for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		},
	};
}

async function opened(
	home: ClaudeHome,
	holders: HolderSetup,
	sessionId: SessionId,
	addCleanup: (fn: () => Promise<void> | void) => void,
) {
	const project = join(home.configDir, "projects", "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, `${sessionId}.jsonl`), `${JSON.stringify({ type: "summary", summary: "x" })}\n`);
	const stored = { sessionId, summary: "x", lastModified: 1, cwd: home.projectDir };
	const sdk = fakeClaudeSdk({ configRoot: home.configDir, overrides: { getSessionInfo: async () => stored } });
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: join(home.root, "claude") },
		env: claudeTestEnv({ url: "http://127.0.0.1:9", home }),
		stateDir: join(home.root, "state"),
		holders,
		clientApp: "broski/test",
		sdk,
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	addCleanup(() => backend.dispose());
	const recorder = new SessionRecorder(WAIT_MS);
	const result = await backend.open({ kind: "existing", session: { backend: "claude-code", sessionId } }, recorder);
	if (result.status === "accepted") addCleanup(() => result.session.close());
	return { result, sdk };
}

test.concurrent("a session whose holder is stopping its CLI is opened anew once the holder has gone, and no holder starts before", async () => {
	const scope = createScope();
	try {
		const { home, holders, sessionId } = scope;
		const stdinEnded = join(home.root, "stdin-ended");
		const launched = await HolderLink.launch(holders, {
			version: HOLDER_VERSION,
			sessionId,
			cwd: home.projectDir,
			command: process.execPath,
			args: ["-e", STUBBORN_CLI],
			env: { STDIN_ENDED: stdinEnded },
			settings: {},
		});
		if (typeof launched === "string") throw new Error(launched);
		let stopEnded = false;
		const stopped = launched.link.stop().then(() => {
			stopEnded = true;
		});
		const deadline = Date.now() + WAIT_MS;
		while (!existsSync(stdinEnded)) {
			if (Date.now() > deadline) throw new Error("the CLI's stdin never ended");
			await Bun.sleep(10);
		}

		const { result, sdk } = await opened(home, holders, sessionId, scope.addCleanup);
		expect(result).toMatchObject({ status: "accepted" });
		expect(stopEnded).toBe(true);
		expect(holderDirs(holders.root)).toEqual([]);
		expect(sdk.started.map((params) => params.options?.resume)).toEqual([sessionId]);
		await stopped;
	} finally {
		await scope.dispose();
	}
});

test.concurrent(
	"a session whose holder is still stopping its CLI past the longest stop is refused busy, and nothing starts",
	async () => {
		const scope = createScope();
		try {
			const { home, holders, sessionId } = scope;
			const dir = join(holders.root, "stuck");
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(metaOf(dir), JSON.stringify({ sessionId }));
			const stuck = createServer((socket) => socket.end(controlLine({ holder: "stopping" })));
			await new Promise<void>((resolve) => stuck.listen(socketOf(dir), resolve));
			scope.addCleanup(() => new Promise<void>((resolve) => stuck.close(() => resolve())));

			const began = Date.now();
			const { result, sdk } = await opened(home, holders, sessionId, scope.addCleanup);
			expect(result).toEqual({
				status: "rejected",
				rejection: { code: "busy", message: "the session's Claude Code is still shutting down; try again" },
			});
			expect(Date.now() - began).toBeGreaterThanOrEqual(STOP_BUDGET_MS);
			expect(holderDirs(holders.root)).toEqual([dir]);
			expect(sdk.started).toEqual([]);
		} finally {
			await scope.dispose();
		}
	},
	WAIT_MS * 2,
);
