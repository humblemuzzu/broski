/**
 * `BridgeCore.handoff`: a session let go to a terminal (core README §27). Refused `busy` while the core holds work of
 * it, before the backend is asked anything. The backend's offer changes nothing: a viewed session it refuses (any way,
 * a throw and an unrunnable command included) keeps its stream, its `OpenSession` and its viewers, and reads no notice.
 * Only an offer accepted closes the session, before the backend releases it; the stream's last notice says whether the
 * conversation moved, so a release refused, or past the deadline, says it stayed, and the session opens again.
 */

import { describe, expect, test } from "bun:test";
import {
	type ActionResult,
	type AgentBackend,
	HANDOFF_RELEASE_MS,
	type HandoffOffer,
	type Rejected,
	type SessionRef,
} from "../contract";
import { HANDOFF_DEADLINE_MS } from "../core/handoff";
import { type CoreRig, promptInput, quiesce, RIG_CWD, startCoreRig, type TestClient } from "./helpers/core-rig";

const HOLD = [{ kind: "text" as const, text: "Working." }, { kind: "hold" as const }];
const RESUME = { cwd: RIG_CWD, argv: ["/usr/local/bin/pi", "--session", "s"] };
const ACCEPTED: ActionResult = { status: "accepted" };
const MOVED = "This conversation goes on in a terminal on the Mac.";
const STAYED = "This conversation stays here: it could not move to a terminal on the Mac.";

type Answer = () => Promise<HandoffOffer | Rejected>;

/** A fake whose `handoff` answers as `answer` says, recording each session asked and released. */
async function rigWith(answer: Answer) {
	const asked: string[] = [];
	const closedAtRelease: number[] = [];
	const rig: CoreRig = await startCoreRig({
		adapt: (backend): AgentBackend => ({
			...backend,
			handoff: async (ref: SessionRef) => {
				asked.push(ref.sessionId);
				const offer = await answer();
				if (offer.status === "rejected") return offer;
				const release = () => {
					closedAtRelease.push(rig.opens.closed.length);
					return offer.release();
				};
				return { ...offer, release };
			},
		}),
	});
	return { rig, asked, closedAtRelease };
}

const offering =
	(release: () => Promise<ActionResult> = async () => ACCEPTED, resume = RESUME): Answer =>
	async () => ({ status: "accepted", resume, release });

const refusing =
	(code: Rejected["rejection"]["code"]): Answer =>
	async () => ({ status: "rejected", rejection: { code, message: code } });

function notices(phone: TestClient, session: SessionRef): string[] {
	return phone.events(session).flatMap((event) => (event.type === "notice" ? [event.text] : []));
}

async function attached(rig: CoreRig, phone: TestClient): Promise<SessionRef> {
	const session = rig.fake.fake.seed({ cwd: RIG_CWD });
	await phone.ok("session.attach", { session });
	return session;
}

async function stillWorks(rig: CoreRig, phone: TestClient, session: SessionRef): Promise<void> {
	rig.fake.fake.script(session, [{ kind: "text", text: "Still here." }]);
	await phone.ok("prompt", { session, input: promptInput("Go on") });
	await quiesce();
	expect(phone.events(session).some((event) => event.type === "run_finished")).toBe(true);
}

describe("letting a session go to a terminal", () => {
	test("a working or held session stays, and its backend is not asked", async () => {
		const { rig, asked } = await rigWith(offering());
		const phone = await rig.client("a");
		const session = await attached(rig, phone);
		rig.fake.fake.script(session, HOLD);
		await phone.ok("prompt", { session, input: promptInput("Go") });
		await quiesce();
		expect(await rig.core.handoff(session)).toMatchObject({ rejection: { code: "busy" } });

		const held = rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await rig.core.hold(held)).toEqual({ status: "accepted" });
		expect(await rig.core.handoff(held)).toMatchObject({ rejection: { code: "busy" } });
		expect(asked).toEqual([]);
		rig.core.release(held);
	});

	test("a viewed session the backend refuses keeps its stream, unclosed and with no notice", async () => {
		const refusals: Array<[Answer, string]> = [
			[refusing("busy"), "busy"],
			[refusing("not_found"), "not_found"],
			[refusing("unsupported"), "unsupported"],
			[refusing("backend_error"), "backend_error"],
			[() => Promise.reject(new Error("broken adapter")), "backend_error"],
			[offering(async () => ACCEPTED, { cwd: RIG_CWD, argv: [] }), "backend_error"],
		];
		for (const [answer, code] of refusals) {
			const { rig, closedAtRelease } = await rigWith(answer);
			const phone = await rig.client("a");
			const session = await attached(rig, phone);
			expect(await rig.core.handoff(session)).toMatchObject({ rejection: { code } });
			expect(rig.opens.closed).toEqual([]);
			expect(closedAtRelease).toEqual([]);
			expect(notices(phone, session)).toEqual([]);
			await stillWorks(rig, phone, session);
		}
	});

	test("an accepted offer closes the session, then the backend releases it, then the stream says it moved", async () => {
		const { rig, asked, closedAtRelease } = await rigWith(offering());
		const phone = await rig.client("a");
		const session = await attached(rig, phone);
		expect(await rig.core.handoff(session)).toEqual({ status: "accepted", ...RESUME });
		expect(closedAtRelease).toEqual([1]);
		expect(phone.events(session).at(-1)).toEqual({ type: "notice", level: "info", text: MOVED });
		const prompt = await phone.request("prompt", { session, input: promptInput("Still there?") });
		expect(prompt).toMatchObject({ type: "error", error: { code: "not_attached" } });

		const unopened = rig.fake.fake.seed({ cwd: RIG_CWD });
		expect(await rig.core.handoff(unopened)).toEqual({ status: "accepted", ...RESUME });
		expect(asked).toEqual([session.sessionId, unopened.sessionId]);
		expect(closedAtRelease).toEqual([1, 1]);
		expect(rig.log.errors).toEqual([]);
	});

	test("a release the backend refuses ends the stream saying it stayed, and the session opens again", async () => {
		const busy: ActionResult = { status: "rejected", rejection: { code: "busy", message: "a terminal took it" } };
		const { rig } = await rigWith(offering(async () => busy));
		const phone = await rig.client("a");
		const session = await attached(rig, phone);
		expect(await rig.core.handoff(session)).toEqual(busy);
		expect(notices(phone, session)).toEqual([STAYED]);
		await phone.ok("session.attach", { session });
		await stillWorks(rig, phone, session);
	});

	test("a release taking the backend's whole bound is answered; past the deadline it stays", async () => {
		let releases = 0;
		const slow = (ms: number) => () => {
			releases += 1;
			return new Promise<ActionResult>((resolve) => slowRig.rig.clock.after(ms, () => resolve(ACCEPTED)));
		};
		let ms = HANDOFF_RELEASE_MS;
		const slowRig = await rigWith(async () => ({ status: "accepted", resume: RESUME, release: slow(ms) }));
		const { rig } = slowRig;
		const phone = await rig.client("a");
		const session = await attached(rig, phone);
		const answer = rig.core.handoff(session);
		while (releases < 1) await quiesce();
		rig.clock.advance(HANDOFF_RELEASE_MS);
		expect(await answer).toEqual({ status: "accepted", ...RESUME });
		expect(notices(phone, session)).toEqual([MOVED]);

		ms = HANDOFF_DEADLINE_MS * 2;
		const late = await attached(rig, phone);
		const refused = rig.core.handoff(late);
		while (releases < 2) await quiesce();
		rig.clock.advance(HANDOFF_DEADLINE_MS);
		expect(await refused).toMatchObject({ rejection: { code: "backend_error" } });
		await quiesce();
		expect(notices(phone, late)).toEqual([STAYED]);
	});

	test("an offer that never comes is refused at the deadline, with nothing closed", async () => {
		const { rig } = await rigWith(() => new Promise(() => undefined));
		const phone = await rig.client("a");
		const session = await attached(rig, phone);
		const answer = rig.core.handoff(session);
		await quiesce();
		rig.clock.advance(HANDOFF_DEADLINE_MS);
		expect(await answer).toMatchObject({ rejection: { code: "backend_error" } });
		expect(rig.opens.closed).toEqual([]);
		expect(notices(phone, session)).toEqual([]);
		await stillWorks(rig, phone, session);
	});

	test("a backend without handoff and an unknown backend are refused", async () => {
		const plain = await startCoreRig();
		const session = plain.fake.fake.seed({ cwd: RIG_CWD });
		expect(await plain.core.handoff(session)).toMatchObject({ rejection: { code: "unsupported" } });
		expect(await plain.core.handoff({ backend: "nobody", sessionId: "s" })).toMatchObject({
			rejection: { code: "not_found" },
		});
	});
});
