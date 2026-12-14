/**
 * A template file edited while a terminal's Pi runs: Pi expands from the template it loaded, and reads the file again
 * only on a reload (pi-coding-agent 1.10.0 `dist/core/agent-session.js:1364-1366, 1805`, `dist/core/prompt-templates.js:
 * 268-282`), so the link, which can only read the file, can no longer tell what Pi makes of it: an edit can only ever
 * leave a run without the phone's id.
 */

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promptInput } from "../../contract/testing/conformance-harness";
import type { LiveRig } from "./helpers/live-rig";
import { sendTemplate, until, usersSince, watchedAfterLink } from "./helpers/phone-templates";
import { TEMPLATE_MARKER, TEMPLATE_NAME } from "./helpers/pi-world";
import { holdAt, say } from "./helpers/scenarios";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

const TWIN = "drv-twin";

/** A second template whose body is the driver's, so Pi expands `/drv-twin x` and `/drv-template x` alike. */
function writeTwin(t: LiveRig): void {
	writeFileSync(
		join(t.world.env.agentDir, "prompts", `${TWIN}.md`),
		`---\ndescription: twin\n---\n${TEMPLATE_MARKER} $ARGUMENTS\n`,
	);
}

function editTwin(t: LiveRig): void {
	writeFileSync(
		join(t.world.env.agentDir, "prompts", `${TWIN}.md`),
		"---\ndescription: edited\n---\nEDITED $ARGUMENTS\n",
	);
}

function editTemplate(t: LiveRig): void {
	writeFileSync(
		join(t.world.env.agentDir, "prompts", `${TEMPLATE_NAME}.md`),
		"---\ndescription: edited\n---\nEDITED $ARGUMENTS\n",
	);
}

describe("a template file edited after Pi loaded it", () => {
	test("between the phone's send and a held identical terminal prompt starting the run: neither is named", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs);
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:interactive");
		const typed = terminal.session.prompt(`/${TEMPLATE_NAME} same late-hold`);
		await typedHook.entered.promise;
		const phoneHook = t.router.arm("rig:extension");
		await sendTemplate(live, "same late-hold");
		await phoneHook.entered.promise;
		editTemplate(t);

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Typed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
		]);
		await live.close();
	});

	test("a terminal prompt written otherwise that Pi expands alike, held past the send of an edit: neither is named", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs);
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:interactive");
		const typed = terminal.session.prompt(`/${TEMPLATE_NAME} "same" late-hold`);
		await typedHook.entered.promise;
		const phoneHook = t.router.arm("rig:extension");
		await sendTemplate(live, "same late-hold");
		await phoneHook.entered.promise;
		editTemplate(t);

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Typed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
		]);
		await live.close();
	});

	test("before the phone's first send of it: Pi expands the text it loaded, and the run gets no id", async () => {
		const { t, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		editTemplate(t);
		t.router.script(id, [say("Templated.")]);
		await sendTemplate(live, "z");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} z`, undefined]]);
		await live.close();
	});

	test("after its first use: the body Pi loaded is kept, and the phone's next send is named", async () => {
		const { t, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [say("First."), say("Second.")]);
		const first = await sendTemplate(live, "a");
		await live.waitFor("run_finished", () => true, mark);
		editTemplate(t);
		const between = live.recorder.items.length;
		const second = await sendTemplate(live, "b");
		await live.waitFor("run_finished", () => true, between);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} a`, first],
			[`${TEMPLATE_MARKER} b`, second],
		]);
		await live.close();
	});

	test("another template Pi expands alike, edited after the phone's send, its terminal prompt starting first: no id", async () => {
		const { t, terminal, live, id } = await watchedAfterLink(rigs, writeTwin);
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:interactive");
		const typed = terminal.session.prompt(`/${TWIN} same late-hold`);
		await typedHook.entered.promise;
		const phoneHook = t.router.arm("rig:extension");
		await sendTemplate(live, "same late-hold");
		await phoneHook.entered.promise;
		editTwin(t);

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Typed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
			[`${TEMPLATE_MARKER} same late-hold`, undefined],
		]);
		await live.close();
	});

	test("the phone's prompt of it, which names no run, leaves the phone's next template of another file named", async () => {
		const { t, live, id } = await rigs.watched(writeTwin);
		const mark = live.recorder.items.length;
		editTemplate(t);
		t.router.script(id, [say("Edited."), say("Twin.")]);
		await sendTemplate(live, "z");
		await live.waitFor("run_finished", () => true, mark);
		const between = live.recorder.items.length;
		const clientRequestId = crypto.randomUUID();
		const input = promptInput("y", "start", clientRequestId, { attachments: [], command: `prompt:${TWIN}` });
		expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
		await live.waitFor("run_finished", () => true, between);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} z`, undefined],
			[`${TEMPLATE_MARKER} y`, clientRequestId],
		]);
		await live.close();
	});
});
