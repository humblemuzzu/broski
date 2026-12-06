/**
 * `BridgeCore.handoff`: a session let go to a terminal (core README §27). Refused `busy` while the core holds work of
 * it (a run, a holder), before the backend is asked anything; an idle viewed session's stream ends with a notice and its
 * `OpenSession` closes before the backend ends its process; a backend without `handoff`, one that throws, never answers
 * or answers no command is refused, and nothing is answered or aborted on anyone's behalf.
 */

import { describe, expect, test } from "bun:test";
import type { AgentBackend, HandoffResult, SessionRef } from "../contract";
import { HANDOFF_DEADLINE_MS } from "../core/handoff";
import { promptInput, quiesce, RIG_CWD, startCoreRig } from "./helpers/core-rig";

const HOLD = [{ kind: "text" as const, text: "Working." }, { kind: "hold" as const }];
const RESUME = { cwd: RIG_CWD, argv: ["/usr/local/bin/pi", "--session", "s"] };

/** A fake whose `handoff` records each session asked, with how many sessions the core had closed by then. */
async function rigWith(answer: () => Promise<HandoffResult>) {
	const asked: string[] = [];
	const closedBefore: number[] = [];
	let closes = () => 0;
	const rig = await startCoreRig({
		adapt: (backend): AgentBackend => ({
			...backend,
			handoff: async (ref: SessionRef) => {
				asked.push(ref.sessionId);
				closedBefore.push(closes());
				return answer();
			},
		}),
	});
	closes = () => rig.opens.closed.length;
	return { rig, asked, closedBefore };
}

describe("letting a session go to a terminal", () => {
	test("a working or held session stays, and its backend is not asked", async () => {
		const { rig, asked } = await rigWith(async () => ({ status: "accepted", ...RESUME }));
		const phone = await rig.client("a");
		const session = rig.fake.fake.seed({ cwd: RIG_CWD });
		rig.fake.fake.script(session, HOLD);
		await phone.ok("session.attach", { session });
		await phone.ok("prompt", { session, input: promptInput("Go") });
		await quiesce();
		expect(await rig.core.handoff(session)).toMatchObject({ rejection: { code: "busy" } });
		rig.fake.fake.release(session);
		await quiesce();

		const held = rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await rig.core.hold(held)).toEqual({ status: "accepted" });
		expect(await rig.core.handoff(held)).toMatchObject({ rejection: { code: "busy" } });
		expect(asked).toEqual([]);
		rig.core.release(held);
	});

	test("an idle viewed session's stream ends with a notice, then its backend lets it go", async () => {
		const { rig, asked, closedBefore } = await rigWith(async () => ({ status: "accepted", ...RESUME }));
		const phone = await rig.client("a");
		const session = rig.fake.fake.seed({ cwd: RIG_CWD });
		await phone.ok("session.attach", { session });
		expect(await rig.core.handoff(session)).toEqual({ status: "accepted", ...RESUME });
		expect(asked).toEqual([session.sessionId]);
		expect(closedBefore).toEqual([1]);
		const last = phone.events(session).at(-1);
		expect(last).toMatchObject({ type: "notice", level: "info" });

		const unopened = rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await rig.core.handoff(unopened)).toEqual({ status: "accepted", ...RESUME });
		expect(asked).toEqual([session.sessionId, unopened.sessionId]);
		expect(rig.log.errors).toEqual([]);
	});

	test("a backend without handoff, a broken one and an unknown backend are refused", async () => {
		const plain = await startCoreRig();
		const session = plain.fake.fake.seed({ cwd: RIG_CWD });
		expect(await plain.core.handoff(session)).toMatchObject({ rejection: { code: "unsupported" } });
		expect(await plain.core.handoff({ backend: "nobody", sessionId: "s" })).toMatchObject({
			rejection: { code: "not_found" },
		});

		const thrown = await rigWith(async () => {
			throw new Error("broken adapter");
		});
		const broken = thrown.rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await thrown.rig.core.handoff(broken)).toMatchObject({ rejection: { code: "backend_error" } });
		expect(thrown.rig.log.errors.some((line) => line.includes("handoff() threw"))).toBe(true);

		const empty = await rigWith(async () => ({ status: "accepted", cwd: RIG_CWD, argv: [] }));
		const nothing = empty.rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await empty.rig.core.handoff(nothing)).toMatchObject({ rejection: { code: "backend_error" } });

		const silent = await rigWith(() => new Promise(() => undefined));
		const waiting = silent.rig.fake.fake.seed({ cwd: RIG_CWD });
		const answer = silent.rig.core.handoff(waiting);
		await quiesce();
		silent.rig.clock.advance(HANDOFF_DEADLINE_MS);
		expect(await answer).toMatchObject({ rejection: { code: "backend_error" } });
	});
});
