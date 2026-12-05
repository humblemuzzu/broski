/**
 * Adapter README D32: a session whose holder is stopping its CLI when a bridge opens it is refused `busy`, so no second
 * CLI starts beside the one still on the session. The holder is the real one, run from source; its CLI is a stand-in
 * that outlasts its stdin's end and SIGTERM, so the holder's ladder keeps it stopping until SIGKILL.
 */

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { holderDirs, stopHolders } from "../../../adapter-kit/holder/holders";
import { HolderLink } from "../../../adapter-kit/holder/link";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import { HOLDER_VERSION } from "../../../backends/claude-code/holder/protocol";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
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

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("a session whose holder is stopping its CLI is refused busy, and no other holder starts", async () => {
	const home = createClaudeHome({ git: false });
	cleanups.push(() => home.cleanup());
	const holders = testHolders(home.root);
	cleanups.push(async () => void (await stopHolders(holders.root)));
	const sessionId = crypto.randomUUID();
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
	const stopped = launched.link.stop();
	const deadline = Date.now() + WAIT_MS;
	while (!existsSync(stdinEnded)) {
		if (Date.now() > deadline) throw new Error("the CLI's stdin never ended");
		await Bun.sleep(20);
	}

	const env = claudeTestEnv({ url: "http://127.0.0.1:9", home });
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: join(home.root, "claude") },
		env,
		stateDir: join(home.root, "state"),
		holders,
		clientApp: "broski/test",
		sdk: fakeClaudeSdk(),
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	cleanups.push(() => backend.dispose());
	const opened = await backend.open(
		{ kind: "existing", session: { backend: "claude-code", sessionId } },
		new SessionRecorder(WAIT_MS),
	);
	expect(opened).toEqual({
		status: "rejected",
		rejection: { code: "busy", message: "the session's Claude Code is still shutting down; try again" },
	});
	expect(holderDirs(holders.root)).toHaveLength(1);
	await stopped;
});
