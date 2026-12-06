/**
 * A hosted session let go to a terminal (README §10), on the production backend with the test's own clock, every `agy`
 * it starts answering as `answering-agy.ts` says (ACP's documented `session/new`, the `plain-turn` recording's turn, the
 * `load-replay` recording's `session/close`). While a turn runs it is refused `busy` and keeps its presence lock; once
 * idle it closes at once, with no unviewed grace, and its lock is free for the terminal `agy` the answer names. A
 * session whose lock a terminal holds (another real process taking agy's presence lock) is refused.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityBackendOf } from "../../backends/antigravity/backend";
import { PresenceLocks } from "../../backends/antigravity/live/lock";
import { fileLock } from "../../platform/file-lock";
import { fitImageBase64 } from "../../platform/image-fit";
import { journalsIn } from "../../server/json-lines-journal";
import { ManualClock, promptInput } from "../helpers/core-rig";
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

function rig() {
	root = realpathSync(mkdtempSync(join(tmpdir(), "broski-agy-handoff-")));
	const cwd = join(root, "project");
	const presenceDir = join(root, "presence");
	const agyPath = join(root, "bin", "agy");
	mkdirSync(cwd);
	const listed = { result: { sessions: [{ sessionId: HELD, cwd, updatedAt: "2026-12-04T06:00:00Z" }] } };
	const agy = new AnsweringAgy(
		{ initialize: [recordedFrontInitialize()], "session/new": [DOCUMENTED_NEW_SESSION], "session/close": [CLOSED] },
		{ initialize: [INIT_1_5_24], "session/list": [listed] },
	);
	const faults: string[] = [];
	const backend = antigravityBackendOf(
		{
			install: { cli: { found: true, path: agyPath }, env: {}, voidDir: join(root, "void"), presenceDir },
			bridgeVersion: "0.0.0-test",
			fileLock,
			fitImage: fitImageBase64,
			journal: journalsIn(join(root, "antigravity"), (message) => faults.push(message)),
			launch: agy.launch,
			stamp: async () => "test",
			cleanConversation: async () => ({ ok: true, result: undefined }),
			log: (message) => faults.push(message),
			clock: new ManualClock(),
		},
		{ catalog: { emit: () => undefined } },
	);
	return { backend, agy, cwd, agyPath, presenceDir, faults, locks: new PresenceLocks(presenceDir, fileLock) };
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
		const resume = await backend.handoff?.(ref);
		expect(resume).toEqual({ status: "accepted", cwd, argv: [agyPath, "--conversation", ref.sessionId] });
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
