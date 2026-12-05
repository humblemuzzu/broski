/**
 * A prompt of the terminal's that Pi turns into the very text it makes of the phone's template: the link cannot tell
 * whose run that text starts, so the run gets no id, whether that prompt is still held or Pi dropped it, until sixteen
 * newer prompts push it out; another text is named as usual, and the phone's own earlier prompt never stands in the way
 * of the same text sent again.
 */

import { describe, expect, test } from "bun:test";
import { sendTemplate, until, usersSince, watchedAfterLink, withoutKey } from "./helpers/phone-templates";
import { TEMPLATE_MARKER, TEMPLATE_NAME } from "./helpers/pi-world";
import { holdAt, say } from "./helpers/scenarios";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

describe("a prompt of the terminal's that gives the phone's own text leaves the run without an id", () => {
	test("typed, held past the phone's send, and starting the run first: neither is named, and the same text sent once both are in is", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs);
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:interactive");
		const typed = terminal.session.prompt(`/${TEMPLATE_NAME} same late-hold`);
		await typedHook.entered.promise;
		const phoneHook = t.router.arm("rig:extension");
		await sendTemplate(live, "same late-hold");
		await phoneHook.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Typed."), say("Templated."), say("Again.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		const after = live.recorder.items.length;
		const again = await sendTemplate(live, "same late-hold");
		await live.waitFor("run_finished", () => true, after);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
			[`${TEMPLATE_MARKER} same late-hold`, again],
		]);
		await live.close();
	});

	test("typed and dropped for a model with no key: the same text gets no id, another text does", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		await expect(terminal.session.prompt(`/${TEMPLATE_NAME} same`)).rejects.toThrow(/No API key found/);
		await restore();

		t.router.script(id, [say("Same."), say("Other."), say("Same again.")]);
		await sendTemplate(live, "same");
		await live.waitFor("run_finished", () => true, mark);
		const between = live.recorder.items.length;
		const other = await sendTemplate(live, "other");
		await live.waitFor("run_finished", () => true, between);
		const last = live.recorder.items.length;
		await sendTemplate(live, "same");
		await live.waitFor("run_finished", () => true, last);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} same`, undefined],
			[`${TEMPLATE_MARKER} other`, other],
			[`${TEMPLATE_MARKER} same`, undefined],
		]);
		await live.close();
	});

	test("typed and dropped, then sixteen more dropped: the first is forgotten, and the same text is named again", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		for (const text of ["same", ...Array.from({ length: 16 }, (_, i) => `filler ${i}`)]) {
			await expect(terminal.session.prompt(`/${TEMPLATE_NAME} ${text}`)).rejects.toThrow(/No API key found/);
		}
		await restore();

		t.router.script(id, [say("Same.")]);
		const same = await sendTemplate(live, "same");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} same`, same]]);
		await live.close();
	});

	test("the phone's own, dropped for a model with no key: the same text sent again is named", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		await sendTemplate(live, "same");
		await terminals.failed();
		await restore();

		t.router.script(id, [say("Templated.")]);
		const again = await sendTemplate(live, "same");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} same`, again]]);
		await live.close();
	});
});
