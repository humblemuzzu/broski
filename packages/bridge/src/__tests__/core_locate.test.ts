/**
 * `BridgeCore.locate`: which session a terminal's program runs, as the backends recognise it (`AgentBackend.locate`).
 * Every backend is asked; the first in the registry's order that names a session of its own answers. When none does,
 * the answer is "unknown" if any could not tell (said so, threw, never answered, or named what is no session of its
 * own), so the daemon keeps a link it has; only when every backend recognises nothing is the answer none.
 */

import { expect, test } from "bun:test";
import type { AgentBackend, Located, SessionRef, TerminalFacts } from "../contract";
import { createFakeBackend } from "../contract/testing/fake-backend";
import { LOCATE_DEADLINE_MS } from "../core/locate";
import { startCoreRig } from "./helpers/core-rig";

const ref = (backend: string, sessionId: string): SessionRef => ({ backend, sessionId });

/** Group 1 is a Pi program, 2 is claimed by both, 3 and 10 Pi names as Claude Code's, 8 Pi cannot tell. */
async function piLocate({ group }: TerminalFacts): Promise<Located> {
	if (group === 1 || group === 2) return ref("pi", `pi-${group}`);
	if (group === 8) return "unknown";
	return group === 3 || group === 10 ? ref("claude-code", "stolen") : undefined;
}

/** Group 5 throws, 6 never answers, 8 Claude Code knows. */
async function claudeLocate({ group }: TerminalFacts): Promise<Located> {
	if (group === 5) throw new Error("broken adapter");
	if (group === 6) return new Promise(() => undefined);
	return (group >= 2 && group <= 4) || group === 8 ? ref("claude-code", `cc-${group}`) : undefined;
}

test("the first backend that recognises the program names its session, and one that could not tell keeps it unknown", async () => {
	const rig = await startCoreRig({ adapt: (backend): AgentBackend => ({ ...backend, locate: piLocate }) });
	await rig.core.addBackend("claude-code", async (host) => ({
		...createFakeBackend(host, { id: "claude-code" }),
		locate: claudeLocate,
	}));
	const { core } = rig;
	expect(await core.locate({ group: 1, cwd: "/Users/me/src", agent: "pi" })).toEqual(ref("pi", "pi-1"));
	expect(await core.locate({ group: 2 })).toEqual(ref("pi", "pi-2"));
	expect(await core.locate({ group: 3 })).toEqual(ref("claude-code", "cc-3"));
	expect(await core.locate({ group: 4 })).toEqual(ref("claude-code", "cc-4"));
	expect(await core.locate({ group: 8 })).toEqual(ref("claude-code", "cc-8"));
	expect(await core.locate({ group: 7 })).toBeUndefined();
	expect(await core.locate({ group: 5 })).toBe("unknown");
	expect(await core.locate({ group: 10 })).toBe("unknown");

	const hanging = core.locate({ group: 6 });
	await Bun.sleep(0);
	rig.clock.advance(LOCATE_DEADLINE_MS);
	expect(await hanging).toBe("unknown");
	expect(rig.log.errors.some((line) => line.includes("claude-code locate() threw"))).toBe(true);
	expect(rig.log.errors.some((line) => line.includes("pi locate() named no session of its own"))).toBe(true);
});

test("a backend that could not tell, and none that names a session, is unknown", async () => {
	const rig = await startCoreRig({
		adapt: (backend): AgentBackend => ({ ...backend, locate: async () => "unknown" }),
	});
	expect(await rig.core.locate({ group: 9 })).toBe("unknown");
});
