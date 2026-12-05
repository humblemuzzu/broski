/**
 * A prompt the phone sends into a terminal's session that Pi turns into something else: a template Pi expands, shown
 * once as Pi expanded it under the phone's own `clientRequestId`; an extension command Pi runs instead, answered
 * `handled` as Pi answers it over RPC, the message it sends shown once as the terminal's own. A template Pi drops
 * (an `input` hook handles it, the model has no key) or queues behind the terminal's own prompt gives its id and its
 * images to no other message.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentEvent } from "../../contract";
import { type LiveSession, promptInput } from "../../contract/testing/conformance-harness";
import { userItems } from "./helpers/live-steps";
import { TEMPLATE_MARKER, TEMPLATE_NAME } from "./helpers/pi-world";
import { holdAt, PROVIDER, say } from "./helpers/scenarios";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const TYPED = "fix the failing test";

/** The phone sends the driver's template with `args` and an image; the terminal answers that it started. */
async function sendTemplate(live: LiveSession, args: string): Promise<void> {
	const input = promptInput(args, "start", crypto.randomUUID(), {
		attachments: [{ kind: "image", mimeType: "image/png", data: PIXEL, name: "pixel.png" }],
		command: `prompt:${TEMPLATE_NAME}`,
	});
	expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
}

/** Each user message since `mark`: its text, its `clientRequestId`, how many attachments it carries. */
function usersSince(live: LiveSession, mark: number): [string, string | undefined, number][] {
	return live
		.events()
		.slice(mark)
		.flatMap((event: AgentEvent): [string, string | undefined, number][] =>
			event.type === "user_message" ? [[event.text, event.clientRequestId, event.attachments.length]] : [],
		);
}

async function until(done: () => boolean): Promise<void> {
	while (!done()) await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("a prompt the phone sends into a terminal", () => {
	test("a template is one user message, as Pi expanded it, under the phone's id", async () => {
		const { t, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [say("Templated.")]);
		const clientRequestId = crypto.randomUUID();
		const input = promptInput("typed", "start", clientRequestId, { attachments: [], command: "prompt:drv-template" });
		expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
		await live.waitFor("run_finished", () => true, mark);

		const users = live
			.events()
			.slice(mark)
			.filter((event) => event.type === "user_message");
		expect(users.map((event) => [event.text, event.clientRequestId])).toEqual([
			[`${TEMPLATE_MARKER} typed`, clientRequestId],
		]);
		const page = await t.backend.readTranscript({ backend: "pi", sessionId: id }, { limit: 50 });
		if (page.status !== "accepted") throw new Error(page.rejection.message);
		expect(userItems(page.page.items).map((item) => item.text)).toEqual([`${TEMPLATE_MARKER} typed`, "ping"]);
		await live.close();
	});

	test("a template after a run the terminal steered is still shown under the phone's id", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Steered."), say("Templated.")]);
		const before = live.recorder.items.length;
		const running = terminal.session.prompt("keep going");
		await t.router.entered(id);
		await terminal.session.prompt(TYPED, { streamingBehavior: "steer" });
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, before);

		const mark = live.recorder.items.length;
		const clientRequestId = crypto.randomUUID();
		const input = promptInput("after", "start", clientRequestId, { attachments: [], command: "prompt:drv-template" });
		expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} after`, clientRequestId, 0]]);
		await live.close();
	});

	test("an extension command is handled, and the message it sends is one user message", async () => {
		const { t, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [say("Said.")]);
		const input = promptInput("hello", "start", crypto.randomUUID(), { attachments: [], command: "ext:drv-say" });
		expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "handled" });
		await live.waitFor("run_finished", () => true, mark);

		const users = live
			.events()
			.slice(mark)
			.filter((event) => event.type === "user_message");
		expect(users.map((event) => [event.text, event.clientRequestId])).toEqual([["hello", undefined]]);
		await live.close();
	});
});

describe("a template Pi starts no run with", () => {
	test("one an input hook handles gives its id and image to no message typed after it", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		await sendTemplate(live, "drv-drop");
		await t.router.inputNoted(`/${TEMPLATE_NAME} drv-drop`);

		t.router.script(id, [say("Fixed.")]);
		await terminal.session.prompt(TYPED);
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[TYPED, undefined, 0]]);
		await live.close();
	});

	test("one the terminal's model has no key for gives its id and image to no message typed after it", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const models = join(t.world.env.agentDir, "models.json");
		const kept = readFileSync(models, "utf8");
		const refresh = () => terminal.session.modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: false });
		writeFileSync(models, kept.replace(`"apiKey":"scripted-key"`, `"apiKey":"$BROSKI_TEST_NO_SUCH_KEY"`));
		await refresh();
		const mark = live.recorder.items.length;
		await sendTemplate(live, "keyless");
		await terminals.failed();
		expect(terminals.errors).toEqual([expect.stringMatching(/^send_user_message: No API key found/)]);

		writeFileSync(models, kept);
		await refresh();
		t.router.script(id, [say("Fixed.")]);
		await terminal.session.prompt(TYPED);
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[TYPED, undefined, 0]]);
		await live.close();
	});

	test("one an input hook holds while the terminal's own prompt starts the run is queued, and claims nothing", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const hook = t.router.arm("rig:prompt-hook");
		await sendTemplate(live, "drv-gate");
		await hook.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Fixed."), say("Reviewed.")]);
		const running = terminal.session.prompt(TYPED);
		await t.router.entered(id);
		hook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[TYPED, undefined, 0],
			[`${TEMPLATE_MARKER} drv-gate`, undefined, 1],
		]);
		await live.close();
	});

	test("one dropped before a run with no user message gives its id to no steer of that run", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		await sendTemplate(live, "drv-drop");
		await t.router.inputNoted(`/${TEMPLATE_NAME} drv-drop`);

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Steered.")]);
		const running = terminal.session.sendCustomMessage(
			{ customType: "drv-note", content: "a note that starts a turn", display: true },
			{ triggerTurn: true },
		);
		await t.router.entered(id);
		await terminal.session.prompt(TYPED, { streamingBehavior: "steer" });
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[TYPED, undefined, 0]]);
		await live.close();
	});
});
