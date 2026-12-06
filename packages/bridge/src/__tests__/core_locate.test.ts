/**
 * `BridgeCore.locate`: which session a terminal's program runs, as the backends recognise it (`AgentBackend.locate`).
 * Every backend is asked; the first in the registry's order that names a session of its own answers, and one that names
 * another backend's session, throws or never answers costs only its own answer.
 */

import { expect, test } from "bun:test";
import type { AgentBackend, SessionRef, TerminalFacts } from "../contract";
import { createFakeBackend } from "../contract/testing/fake-backend";
import { LOCATE_DEADLINE_MS } from "../core/locate";
import { startCoreRig } from "./helpers/core-rig";

const ref = (backend: string, sessionId: string): SessionRef => ({ backend, sessionId });

/** pid 1 is a Pi program, 2 is claimed by both, 3 Pi names as Claude Code's, which knows it too. */
async function piLocate({ pid }: TerminalFacts): Promise<SessionRef | undefined> {
	if (pid === 1 || pid === 2) return ref("pi", `pi-${pid}`);
	return pid === 3 ? ref("claude-code", "stolen") : undefined;
}

/** pid 5 throws and 6 never answers. */
async function claudeLocate({ pid }: TerminalFacts): Promise<SessionRef | undefined> {
	if (pid === 5) throw new Error("broken adapter");
	if (pid === 6) return new Promise(() => undefined);
	return pid >= 2 && pid <= 4 ? ref("claude-code", `cc-${pid}`) : undefined;
}

test("the first backend that recognises the program names its session, and a broken one names nothing", async () => {
	const rig = await startCoreRig({ adapt: (backend): AgentBackend => ({ ...backend, locate: piLocate }) });
	await rig.core.addBackend("claude-code", async (host) => ({
		...createFakeBackend(host, { id: "claude-code" }),
		locate: claudeLocate,
	}));
	const { core } = rig;
	expect(await core.locate({ pid: 1, cwd: "/Users/me/src", agent: "pi" })).toEqual(ref("pi", "pi-1"));
	expect(await core.locate({ pid: 2 })).toEqual(ref("pi", "pi-2"));
	expect(await core.locate({ pid: 3 })).toEqual(ref("claude-code", "cc-3"));
	expect(await core.locate({ pid: 4 })).toEqual(ref("claude-code", "cc-4"));
	expect(await core.locate({ pid: 5 })).toBeUndefined();
	expect(await core.locate({ pid: 7 })).toBeUndefined();

	const hanging = core.locate({ pid: 6 });
	await Bun.sleep(0);
	rig.clock.advance(LOCATE_DEADLINE_MS);
	expect(await hanging).toBeUndefined();
	expect(rig.log.errors.some((line) => line.includes("claude-code locate() threw"))).toBe(true);
	expect(rig.log.errors.some((line) => line.includes("pi locate() named no session of its own"))).toBe(true);
});
