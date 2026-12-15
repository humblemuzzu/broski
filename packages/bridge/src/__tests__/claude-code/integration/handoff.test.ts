/**
 * Adapter README D33 on the real CLI: a hosted session is let go to a terminal. While its run holds it is refused
 * `busy` and its CLI runs on; once idle and closed (its host in the 30 s idle grace), the offer is the user's own
 * `claude --resume <id>` in the session's folder with that CLI still running, and its release resolves only after the
 * CLI has exited (its register entry gone with it). One that heeds neither its stdin's end nor SIGTERM is killed by its
 * holder's ladder well within `HANDOFF_RELEASE_MS`. A terminal's entry, whatever status it gives (one the register's
 * reader does not map, or none), refuses both the offer and the release, each reading the register afresh.
 */

import { describe, expect, test } from "bun:test";
import { pidExists } from "../../../adapter-kit/process-identity";
import { HANDOFF_RELEASE_MS } from "../../../contract";
import { letGo } from "../../helpers/handoff";
import { registerEntryOf } from "../helpers/terminal-repl";
import { expectNoOrphans } from "../spike/rig/orphans";
import { standInClaude } from "../terminal/register";
import { CLI_TEST_MS, type IntegrationRig, startRig } from "./rig";

expectNoOrphans();

/** A hosted session whose turn ran and whose view closed: idle, its host in the idle grace, its CLI running. */
async function idleWithCli(world: IntegrationRig) {
	const { rig, driver } = world;
	const live = await rig.openNew();
	await rig.arrange(live.ref, { kind: "hold" });
	expect((await live.prompt("Hold on.")).status).toBe("accepted");
	await live.waitFor("run_started");
	expect(await rig.backend.handoff?.(live.ref)).toMatchObject({ rejection: { code: "busy" } });
	const pid = registerEntryOf(world.world.home.configDir, live.ref.sessionId)?.pid;
	if (pid === undefined || !pidExists(pid)) throw new Error("no CLI runs the session");
	await driver.release(live.ref);
	await live.waitFor("run_finished");
	await live.close();
	expect(pidExists(pid)).toBe(true);
	return { live, pid };
}

describe("a hosted session let go to a terminal", () => {
	test.concurrent(
		"refused while its run holds, offered with its CLI running, then released once that CLI ended",
		async () => {
			const world = await startRig();
			try {
				const { live, pid } = await idleWithCli(world);
				const { sessionId } = live.ref;
				const offer = await world.rig.backend.handoff?.(live.ref);
				if (offer?.status !== "accepted") throw new Error(`not offered: ${JSON.stringify(offer)}`);
				expect(offer.resume).toEqual({ cwd: world.driver.cwd, argv: [world.world.cliPath, "--resume", sessionId] });
				expect(pidExists(pid)).toBe(true);
				expect(await offer.release()).toEqual({ status: "accepted" });
				expect(pidExists(pid)).toBe(false);
				expect(registerEntryOf(world.world.home.configDir, sessionId)).toBeUndefined();
				expect(await letGo(world.rig.backend, live.ref)).toEqual({ status: "accepted", ...offer.resume });
			} finally {
				await world.dispose();
			}
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a CLI that heeds neither its stdin's end nor SIGTERM is killed well within the release bound",
		async () => {
			const world = await startRig();
			try {
				const { live, pid } = await idleWithCli(world);
				process.kill(pid, "SIGSTOP");
				const started = Date.now();
				expect(await letGo(world.rig.backend, live.ref)).toMatchObject({ status: "accepted" });
				expect(Date.now() - started).toBeLessThan(HANDOFF_RELEASE_MS - 1_000);
				expect(pidExists(pid)).toBe(false);
				expect(await letGo(world.rig.backend, live.ref)).toMatchObject({ status: "accepted" });
			} finally {
				await world.dispose();
			}
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a terminal holding the session refuses it whatever status its entry gives, read afresh at the offer and the release",
		async () => {
			const world = await startRig();
			try {
				const { live } = await idleWithCli(world);
				const { backend } = world.rig;
				const { configDir } = world.world.home;
				expect(await letGo(backend, live.ref)).toMatchObject({ status: "accepted" });
				const terminal = await standInClaude(configDir, live.ref.sessionId, { status: "requesting" });
				try {
					expect(await backend.handoff?.(live.ref)).toMatchObject({ rejection: { code: "busy" } });
					await terminal.write({ status: undefined });
					expect(await backend.handoff?.(live.ref)).toMatchObject({ rejection: { code: "busy" } });
				} finally {
					terminal.end();
				}
				const offer = await backend.handoff?.(live.ref);
				if (offer?.status !== "accepted") throw new Error(`not offered: ${JSON.stringify(offer)}`);
				const late = await standInClaude(configDir, live.ref.sessionId, { status: "idle" });
				try {
					expect(await offer.release()).toMatchObject({ rejection: { code: "busy" } });
				} finally {
					late.end();
				}
			} finally {
				await world.dispose();
			}
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a session the CLI never wrote is not found, and a subagent's conversation cannot go",
		async () => {
			const world = await startRig();
			try {
				const { rig } = world;
				const missing = { backend: "claude-code", sessionId: crypto.randomUUID() };
				expect(await rig.backend.handoff?.(missing)).toMatchObject({ rejection: { code: "not_found" } });
				const child = { backend: "claude-code", sessionId: `${crypto.randomUUID()}/agent-1` };
				expect(await rig.backend.handoff?.(child)).toMatchObject({ rejection: { code: "unsupported" } });
			} finally {
				await world.dispose();
			}
		},
		CLI_TEST_MS,
	);
});
