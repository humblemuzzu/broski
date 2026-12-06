/**
 * Adapter README D33 on the real CLI: a hosted session is let go to a terminal. While its run holds it is refused
 * `busy` and its CLI runs on; once idle and closed (its host in the 30 s idle grace), `handoff` ends the CLI at once,
 * resolves only after that process has exited and its register entry gone, and answers the user's own
 * `claude --resume <id>` in the session's folder.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { pidExists } from "../../../adapter-kit/process-identity";
import { registerEntryOf } from "../helpers/terminal-repl";
import { expectNoOrphans } from "../spike/rig/orphans";
import { CLI_TEST_MS, type IntegrationRig, startRig } from "./rig";

expectNoOrphans();

let world: IntegrationRig | undefined;

afterEach(async () => {
	await world?.dispose();
	world = undefined;
});

describe("a hosted session let go to a terminal", () => {
	test(
		"refused while its run holds, then its CLI ends before the resume command is answered",
		async () => {
			world = await startRig();
			const { rig, driver } = world;
			const live = await rig.openNew();
			const { sessionId } = live.ref;
			await rig.arrange(live.ref, { kind: "hold" });
			expect((await live.prompt("Hold on.")).status).toBe("accepted");
			await live.waitFor("run_started");
			expect(await rig.backend.handoff?.(live.ref)).toMatchObject({ rejection: { code: "busy" } });
			const pid = registerEntryOf(world.world.home.configDir, sessionId)?.pid;
			expect(pid !== undefined && pidExists(pid)).toBe(true);

			await driver.release(live.ref);
			await live.waitFor("run_finished");
			await live.close();
			expect(pid !== undefined && pidExists(pid)).toBe(true);
			const resume = await rig.backend.handoff?.(live.ref);
			expect(resume).toEqual({
				status: "accepted",
				cwd: driver.cwd,
				argv: [world.world.cliPath, "--resume", sessionId],
			});
			expect(pid !== undefined && pidExists(pid)).toBe(false);
			expect(registerEntryOf(world.world.home.configDir, sessionId)).toBeUndefined();
			expect(await rig.backend.handoff?.(live.ref)).toEqual(resume);
		},
		CLI_TEST_MS,
	);

	test(
		"a session the CLI never wrote is not found, and a subagent's conversation cannot go",
		async () => {
			world = await startRig();
			const { rig } = world;
			const missing = { backend: "claude-code", sessionId: crypto.randomUUID() };
			expect(await rig.backend.handoff?.(missing)).toMatchObject({ rejection: { code: "not_found" } });
			const child = { backend: "claude-code", sessionId: `${crypto.randomUUID()}/agent-1` };
			expect(await rig.backend.handoff?.(child)).toMatchObject({ rejection: { code: "unsupported" } });
		},
		CLI_TEST_MS,
	);
});
