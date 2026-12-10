/**
 * A hosted session let go to a terminal (README §10), on the production backend with the test's own clock, every `agy`
 * it starts answering as `answering-agy.ts` says (ACP's documented `session/new`, the `plain-turn` recording's turn, the
 * `load-replay` recording's `session/close`). While a turn runs it is refused `busy` and keeps its presence lock; once
 * idle the offer changes nothing, and its release closes the host at once, with no unviewed grace, leaving its lock free
 * for the terminal `agy` the offer names. A `session/close` agy leaves unanswered past `HANDOFF_RELEASE_MS` is refused
 * `busy` with the lock still held. A session whose lock a terminal holds (another real process taking agy's presence
 * lock) is refused.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityBackendOf } from "../../backends/antigravity/backend";
import { PresenceLocks } from "../../backends/antigravity/live/lock";
import { HANDOFF_RELEASE_MS } from "../../contract";
import { fileLock } from "../../platform/file-lock";
import { fitImageBase64 } from "../../platform/image-fit";
import { journalsIn } from "../../server/json-lines-journal";
import { ManualClock, promptInput } from "../helpers/core-rig";
import { letGo } from "../helpers/handoff";
import { AnsweringAgy, recordedFrontInitialize } from "./answering-agy";
import { INIT_1_5_24 } from "./backend-rig";
import { lockHolder } from "./lock-holder";
import { answerTo } from "./replay/recorded";
import { frontOf, jobOf, recording } from "./replay/recordings";

let root: string | undefined;

afterEach(() => {
	if (root !== undefined) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

/** protocol/v1/session-setup, "Creating a session" */
const DOCUMENTED_NEW_SESSION = { result: { sessionId: "sess_abc123def456" } };
const HELD = "sess_held0by0terminal";
const PLAIN_TURN = frontOf(recording("plain-turn"));
const CLOSED = { result: answerTo(jobOf(recording("load-replay")), "session/close") };
const SINK = { emit: () => undefined };
const answered = () => Bun.sleep(5);

function rig(closes = [CLOSED]) {
	root = realpathSync(mkdtempSync(join(tmpdir(), "broski-agy-handoff-")));
	const cwd = join(root, "project");
	const appDataDir = join(root, "antigravity-cli");
	const presenceDir = join(appDataDir, "presence");
	const agyPath = join(root, "bin", "agy");
	mkdirSync(cwd);
	const listed = { result: { sessions: [{ sessionId: HELD, cwd, updatedAt: "2026-12-04T06:00:00Z" }] } };
	const agy = new AnsweringAgy(
		{ initialize: [recordedFrontInitialize()], "session/new": [DOCUMENTED_NEW_SESSION], "session/close": closes },
		{ initialize: [INIT_1_5_24], "session/list": [listed] },
	);
	const faults: string[] = [];
	const clock = new ManualClock();
	const backend = antigravityBackendOf(
		{
			install: { cli: { found: true, path: agyPath }, env: {}, voidDir: join(root, "void"), appDataDir },
			bridgeVersion: "0.0.0-test",
			fileLock,
			fitImage: fitImageBase64,
			journal: journalsIn(join(root, "antigravity"), (message) => faults.push(message)),
			launch: agy.launch,
			stamp: async () => "test",
			cleanConversation: async () => ({ ok: true, result: undefined }),
			log: (message) => faults.push(message),
			clock,
		},
		{ catalog: { emit: () => undefined } },
	);
	const locks = new PresenceLocks(presenceDir, fileLock);
	return { backend, agy, clock, cwd, agyPath, presenceDir, faults, locks };
}

test("a session is kept while its turn runs, then closed at once and its lock left for the terminal", async () => {
	const { backend, agy, cwd, agyPath, presenceDir, faults, locks } = rig();
	try {
		const opened = await backend.open({ kind: "new", options: { cwd } }, SINK);
		if (opened.status === "rejected") throw new Error(opened.rejection.message);
		const ref = opened.session.session;
		const prompted = await opened.session.control?.prompt(promptInput("Reply with exactly: ok"));
		expect(prompted).toEqual({ status: "accepted", disposition: "started" });
		expect(await backend.handoff?.(ref)).toMatchObject({ rejection: { code: "busy" } });
		expect(locks.heldElsewhere(ref.sessionId)).toBe(true);

		agy.answerLate("session/prompt", { result: answerTo(PLAIN_TURN, "session/prompt") });
		await answered();
		await opened.session.close();
		const offer = await backend.handoff?.(ref);
		if (offer?.status !== "accepted") throw new Error(`not offered: ${JSON.stringify(offer)}`);
		expect(offer.resume).toEqual({ cwd, argv: [agyPath, "--conversation", ref.sessionId] });
		expect(agy.sent(true)).toEqual(["session/new", "session/prompt"]);
		expect(locks.heldElsewhere(ref.sessionId)).toBe(true);
		expect(await offer.release()).toEqual({ status: "accepted" });
		expect(agy.sent(true)).toEqual(["session/new", "session/prompt", "session/close"]);
		const terminal = await lockHolder(join(presenceDir, `${ref.sessionId}.lock`));
		expect(terminal.first).toBe("held");

		expect(await backend.handoff?.(ref)).toMatchObject({ rejection: { code: "busy" } });
		await terminal.quit();
		expect(faults).toEqual([]);
	} finally {
		await backend.dispose();
	}
});

test("a close agy does not answer in time is refused, its lock kept until the close ends", async () => {
	const { backend, agy, clock, cwd, locks } = rig([]);
	try {
		const opened = await backend.open({ kind: "new", options: { cwd } }, SINK);
		if (opened.status === "rejected") throw new Error(opened.rejection.message);
		const ref = opened.session.session;
		await opened.session.close();
		const released = letGo(backend, ref);
		while (!agy.sent(true).includes("session/close")) await answered();
		clock.advance(HANDOFF_RELEASE_MS);
		expect(await released).toMatchObject({ rejection: { code: "busy" } });
		expect(locks.heldElsewhere(ref.sessionId)).toBe(true);
		agy.answerLate("session/close", CLOSED);
		await answered();
		expect(locks.heldElsewhere(ref.sessionId)).toBe(false);
	} finally {
		await backend.dispose();
	}
});

test("a session a terminal agy holds is refused, and one agy does not have is not found", async () => {
	const { backend, presenceDir } = rig();
	try {
		mkdirSync(presenceDir, { recursive: true });
		const terminal = await lockHolder(join(presenceDir, `${HELD}.lock`));
		expect(terminal.first).toBe("held");
		const ref = { backend: "antigravity", sessionId: HELD };
		expect(await backend.handoff?.(ref)).toMatchObject({ rejection: { code: "busy" } });
		await terminal.quit();
		const missing = { backend: "antigravity", sessionId: "sess_nobody" };
		expect(await backend.handoff?.(missing)).toMatchObject({ rejection: { code: "not_found" } });
	} finally {
		await backend.dispose();
	}
});
