/**
 * A prompt the phone sends into a terminal's session that Pi turns into something else: a template Pi expands, shown
 * once as Pi expanded it under the phone's own `clientRequestId`; an extension command Pi runs instead, answered
 * `handled` as Pi answers it over RPC, the message it sends shown once as the terminal's own.
 */

import { describe, expect, test } from "bun:test";
import { promptInput } from "../../contract/testing/conformance-harness";
import { userItems } from "./helpers/live-steps";
import { TEMPLATE_MARKER } from "./helpers/pi-world";
import { say } from "./helpers/scenarios";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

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
