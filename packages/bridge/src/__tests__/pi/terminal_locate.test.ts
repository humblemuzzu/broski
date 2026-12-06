/**
 * `AgentBackend.locate` on the Pi adapter: a terminal `pi` linked through the real extension, which Pi's own loader
 * runs in a real Pi session and which says hello with its pid over the real socket, is found by the process group that
 * pid is in. The terminals here run in the test's own process, so their group is this one's.
 */

import { describe, expect, test } from "bun:test";
import { execJob, groupOf } from "../helpers/job";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

describe("a terminal pi", () => {
	test("is located by the process group of the pid its link said hello with, and nothing once it quits", async () => {
		const { t, terminals } = await rigs.start();
		const group = await groupOf(process.pid);
		expect(await t.backend.locate?.({ group })).toBeUndefined();

		const terminal = await terminals.open();
		const id = terminal.session.sessionManager.getSessionId();
		await terminals.connected(terminal.file);
		expect(await t.backend.locate?.({ group, agent: "pi" })).toEqual({ backend: "pi", sessionId: id });
		const other = await execJob();
		try {
			expect(await t.backend.locate?.({ group: other.group })).toBeUndefined();
		} finally {
			other.end();
		}

		await terminals.quit();
		const deadline = Date.now() + 5_000;
		while ((await t.backend.locate?.({ group })) !== undefined) {
			if (Date.now() > deadline) throw new Error("the terminal that quit is still located");
			await Bun.sleep(20);
		}
	});
});
