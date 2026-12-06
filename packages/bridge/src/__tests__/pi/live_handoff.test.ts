/**
 * On the real adapter and the real `pi`: a hosted session let go to a terminal (Pi README §1.2). While its run holds it
 * is refused `busy` and its `pi` runs on; once idle, the offer changes nothing and names the session the way Pi's own
 * resume command does, and its release ends the host's `pi` under the session lock before it resolves.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { letGo } from "../helpers/handoff";
import { LiveRig } from "./helpers/live-rig";
import { holdingRun } from "./helpers/live-steps";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();

let t: LiveRig | undefined;

afterEach(async () => {
	await t?.dispose();
	t = undefined;
});

describe("a hosted session let go to a terminal", () => {
	test("refused while its run holds, then its pi ends before the resume command is answered", async () => {
		t = await LiveRig.create({ sessionsAt: "default" });
		const live = await holdingRun(t, {}, "hold on");
		const { sessionId } = live.ref;
		expect(await t.backend.handoff?.(live.ref)).toMatchObject({ rejection: { code: "busy" } });
		expect(t.router.liveRuntimes(sessionId)).toBe(1);

		t.router.release(sessionId);
		await live.waitFor("run_finished");
		expect(t.router.liveRuntimes(sessionId)).toBe(1);
		const offer = await t.backend.handoff?.(live.ref);
		if (offer?.status !== "accepted") throw new Error(`not offered: ${JSON.stringify(offer)}`);
		expect(offer.resume).toEqual({
			cwd: t.cwd,
			argv: [t.world.cliPath, "--agent-dir", t.world.env.agentDir, "--session", sessionId],
		});
		expect(t.router.liveRuntimes(sessionId)).toBe(1);
		expect(await offer.release()).toEqual({ status: "accepted" });
		expect(t.router.liveRuntimes(sessionId)).toBe(0);
	});

	test("a session kept outside the agent's folder is named by its file", async () => {
		t = await LiveRig.create({ sessionsAt: "env" });
		const live = await t.rig.openNew();
		await live.run("hello");
		const resume = await letGo(t.backend, live.ref);
		expect(resume).toMatchObject({
			status: "accepted",
			argv: [t.world.cliPath, "--agent-dir", t.world.env.agentDir, "--session", t.fileOf(live.ref)],
		});
		expect(t.router.liveRuntimes(live.ref.sessionId)).toBe(0);
		const missing = { backend: "pi", sessionId: "no-such-session" };
		expect(await t.backend.handoff?.(missing)).toMatchObject({ rejection: { code: "not_found" } });
	});
});
