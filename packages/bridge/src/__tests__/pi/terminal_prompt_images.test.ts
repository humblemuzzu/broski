/**
 * A prompt is told by its text and its images, the same when a run starts from it and when Pi delivers it into a run:
 * a copy of a held terminal template, queued with an image and delivered, settles that copy and not the held prompt, and
 * a delivered copy with the phone's own image leaves the phone's later send named, since Pi keeps an image's bytes
 * when it adds no hint (`dist/core/agent-session.js:803-826, 1946-1959`).
 */

import { describe, expect, test } from "bun:test";
import type { ImageContent } from "@earendil-works/pi-ai";
import { PIXEL, sendTemplate, until, usersSince, watchedAfterLink } from "./helpers/phone-templates";
import { TEMPLATE_MARKER, TEMPLATE_NAME } from "./helpers/pi-world";
import { holdAt, say } from "./helpers/scenarios";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

const IMAGE: ImageContent = { type: "image", data: PIXEL, mimeType: "image/png" };

describe("a delivered copy of a terminal template settles only the prompt it is", () => {
	test("held without an image, its copy queued with one and delivered, it still keeps the phone's id off its run", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs);
		const mark = live.recorder.items.length;
		const text = `/${TEMPLATE_NAME} x late:a`;
		const held = t.router.arm("rig:a");
		const typed = terminal.session.prompt(text);
		await held.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Queued.")]);
		const other = terminal.session.prompt("go");
		await t.router.entered(id);
		t.router.arm("rig:a").open();
		await terminal.session.prompt(text, { images: [IMAGE], streamingBehavior: "followUp" });
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await other;
		await live.waitFor("run_finished", () => true, mark);
		const between = live.recorder.items.length;

		const phoneHeld = t.router.arm("rig:a");
		t.router.script(id, [holdAt(t.router.newGate(id), "Typed."), say("Phone.")]);
		await sendTemplate(live, "x late:a");
		await phoneHeld.entered.promise;
		held.open();
		await t.router.entered(id);
		phoneHeld.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, between);
		expect(usersSince(live, mark)).toEqual([
			["go", undefined],
			[`${TEMPLATE_MARKER} x late:a`, undefined],
			[`${TEMPLATE_MARKER} x late:a`, undefined],
			[`${TEMPLATE_MARKER} x late:a`, undefined],
		]);
		await live.close();
	});

	test("queued with the phone's image and delivered, it leaves the phone's later send of both named", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs);
		const mark = live.recorder.items.length;
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Queued."), say("Phone.")]);
		const other = terminal.session.prompt("go");
		await t.router.entered(id);
		await terminal.session.prompt(`/${TEMPLATE_NAME} y`, { images: [IMAGE], streamingBehavior: "followUp" });
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await other;
		await live.waitFor("run_finished", () => true, mark);

		const after = live.recorder.items.length;
		const phone = await sendTemplate(live, "y", true);
		await live.waitFor("run_finished", () => true, after);
		expect(usersSince(live, mark)).toEqual([
			["go", undefined],
			[`${TEMPLATE_MARKER} y`, undefined],
			[`${TEMPLATE_MARKER} y`, phone],
		]);
		await live.close();
	});
});
