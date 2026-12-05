/**
 * Which run a template or skill the phone sends into a terminal starts, so the terminal can give that run the phone's
 * id: after Pi dropped an earlier prompt (no key for the model, or an `input` hook after the link's handled it), with
 * nothing to tell the link it did; while another prompt Pi may still start a run with is held after the link; and when
 * an `input` hook after the link's rewrote that prompt. Where the link cannot tell, the run gets no id.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extensionEntry } from "../../backends/pi/terminal/install";
import type { AgentEvent } from "../../contract";
import { type LiveSession, promptInput } from "../../contract/testing/conformance-harness";
import type { LiveRig } from "./helpers/live-rig";
import { TEMPLATE_MARKER, TEMPLATE_NAME } from "./helpers/pi-world";
import { holdAt, PROVIDER, say } from "./helpers/scenarios";
import type { Terminal } from "./helpers/terminal-rig";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

const TYPED = "fix the failing test";
const LATE_EXTENSION = join(import.meta.dir, "helpers", "late-input-extension.ts");

/** The terminal loads the link, then `late-input-extension.ts`, whose `input` handler so runs after the link's. */
function loadAfterLink(t: LiveRig): void {
	const path = join(t.world.env.agentDir, "settings.json");
	const settings = JSON.parse(readFileSync(path, "utf8"));
	settings.extensions = [...settings.extensions, extensionEntry(t.world.env.agentDir), LATE_EXTENSION];
	writeFileSync(path, JSON.stringify(settings, null, 2));
}

async function watchedAfterLink() {
	const watched = await rigs.watched(loadAfterLink);
	const paths = watched.terminal.session.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
	const link = extensionEntry(watched.t.world.env.agentDir);
	expect(paths.filter((path) => path === link)).toEqual([link]);
	expect(paths.indexOf(link)).toBeLessThan(paths.indexOf(LATE_EXTENSION));
	return watched;
}

/** The phone sends the driver's template with `args`; the terminal answers that it started. Its `clientRequestId`. */
async function sendTemplate(live: LiveSession, args: string): Promise<string> {
	const clientRequestId = crypto.randomUUID();
	const input = promptInput(args, "start", clientRequestId, { attachments: [], command: `prompt:${TEMPLATE_NAME}` });
	expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
	return clientRequestId;
}

/** Each user message since `mark`: its text and its `clientRequestId`. */
function usersSince(live: LiveSession, mark: number): [string, string | undefined][] {
	return live
		.events()
		.slice(mark)
		.flatMap((event: AgentEvent): [string, string | undefined][] =>
			event.type === "user_message" ? [[event.text, event.clientRequestId]] : [],
		);
}

async function until(done: () => boolean): Promise<void> {
	while (!done()) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The terminal's model has no key until the returned function puts it back. */
async function withoutKey(t: LiveRig, terminal: Terminal): Promise<() => Promise<void>> {
	const models = join(t.world.env.agentDir, "models.json");
	const kept = readFileSync(models, "utf8");
	const refresh = () => terminal.session.modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: false });
	writeFileSync(models, kept.replace(`"apiKey":"scripted-key"`, `"apiKey":"$BROSKI_TEST_NO_SUCH_KEY"`));
	await refresh();
	return async () => {
		writeFileSync(models, kept);
		await refresh();
	};
}

describe("a template the phone sends after Pi dropped a prompt is named for its run", () => {
	test("the phone's own template dropped for a model with no key, then one sent with the key back", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		await sendTemplate(live, "keyless");
		await terminals.failed();
		expect(terminals.errors).toEqual([expect.stringMatching(/^send_user_message: No API key found/)]);

		await restore();
		t.router.script(id, [say("Templated.")]);
		const keyed = await sendTemplate(live, "keyed");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} keyed`, keyed]]);
		await live.close();
	});

	test("a prompt typed in the terminal that failed for a model with no key", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		await expect(terminal.session.prompt(TYPED)).rejects.toThrow(/No API key found/);

		await restore();
		t.router.script(id, [say("Templated.")]);
		const sent = await sendTemplate(live, "after");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} after`, sent]]);
		await live.close();
	});

	test("a template typed in the terminal that failed for a model with no key", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		const restore = await withoutKey(t, terminal);
		await expect(terminal.session.prompt(`/${TEMPLATE_NAME} typed`)).rejects.toThrow(/No API key found/);

		await restore();
		t.router.script(id, [say("Templated.")]);
		const sent = await sendTemplate(live, "after");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} after`, sent]]);
		await live.close();
	});

	test("the phone's template and a typed prompt that an input hook after the link's handled", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		await sendTemplate(live, "dropped late-drop");
		await t.router.inputNoted(`/${TEMPLATE_NAME} dropped late-drop`);
		await terminal.session.prompt(`${TYPED} late-drop`);
		await t.router.inputNoted(`${TYPED} late-drop`);

		t.router.script(id, [say("Templated.")]);
		const kept = await sendTemplate(live, "kept");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([[`${TEMPLATE_MARKER} kept`, kept]]);
		await live.close();
	});

	test("of two sent before Pi started a run, the run named is the one it starts from; the other queues unnamed", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		const hook = t.router.arm("rig:first");
		await sendTemplate(live, "first late:first");
		await hook.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Second."), say("First.")]);
		const second = await sendTemplate(live, "second");
		await t.router.entered(id);
		hook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} second`, second],
			[`${TEMPLATE_MARKER} first late:first`, undefined],
		]);
		await live.close();
	});
	test("of two sent before Pi started a run, the earlier one that starts it gets neither id", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		const first = t.router.arm("rig:first");
		await sendTemplate(live, "first late:first");
		await first.entered.promise;
		const second = t.router.arm("rig:second");
		await sendTemplate(live, "second late:second");
		await second.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("First."), say("Second.")]);
		first.open();
		await t.router.entered(id);
		second.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} first late:first`, undefined],
			[`${TEMPLATE_MARKER} second late:second`, undefined],
		]);
		await live.close();
	});
});

describe("a prompt held after the link that starts the run takes no id from the phone's template", () => {
	test("a typed prompt held through a run an extension's message started", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:typed");
		const typed = terminal.session.prompt(`${TYPED} late:typed`);
		await typedHook.entered.promise;
		t.router.script(id, [say("Noted.")]);
		await terminal.session.sendCustomMessage(
			{ customType: "drv-note", content: "a note that starts a turn", display: true },
			{ triggerTurn: true },
		);
		await live.waitFor("run_finished", () => true, mark);

		const held = live.recorder.items.length;
		const phoneHook = t.router.arm("rig:phone");
		await sendTemplate(live, "phone late:phone");
		await phoneHook.entered.promise;
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Fixed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, held);
		expect(usersSince(live, mark)).toEqual([
			[`${TYPED} late:typed`, undefined],
			[`${TEMPLATE_MARKER} phone late:phone`, undefined],
		]);
		await live.close();
	});

	test("a prompt typed during a run, held until the run ended", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Done.")]);
		const running = terminal.session.prompt("keep going");
		await t.router.entered(id);
		const typedHook = t.router.arm("rig:typed");
		const typed = terminal.session.prompt(`${TYPED} late:typed`, { streamingBehavior: "followUp" });
		await typedHook.entered.promise;
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, mark);

		const held = live.recorder.items.length;
		const phoneHook = t.router.arm("rig:phone");
		await sendTemplate(live, "phone late:phone");
		await phoneHook.entered.promise;
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Fixed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, held);
		expect(usersSince(live, held)).toEqual([
			[`${TYPED} late:typed`, undefined],
			[`${TEMPLATE_MARKER} phone late:phone`, undefined],
		]);
		await live.close();
	});

	test("a template typed in the terminal while the phone's is held", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		const phoneHook = t.router.arm("rig:phone");
		await sendTemplate(live, "phone late:phone");
		await phoneHook.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Typed."), say("Templated.")]);
		const typed = terminal.session.prompt(`/${TEMPLATE_NAME} typed`);
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			[`${TEMPLATE_MARKER} typed`, undefined],
			[`${TEMPLATE_MARKER} phone late:phone`, undefined],
		]);
		await live.close();
	});
});

describe("a prompt an input hook after the link's rewrote takes no id from the phone's template", () => {
	test("typed after the phone's template that the hook took", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		await sendTemplate(live, "dropped late-drop");
		await t.router.inputNoted(`/${TEMPLATE_NAME} dropped late-drop`);

		t.router.script(id, [say("Fixed.")]);
		await terminal.session.prompt("rewrite: fix the test");
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([["fix the test (rewritten)", undefined]]);
		await live.close();
	});

	test("typed before the phone's template and held until it started the run", async () => {
		const { t, terminal, live, id } = await watchedAfterLink();
		const mark = live.recorder.items.length;
		const typedHook = t.router.arm("rig:typed");
		const typed = terminal.session.prompt("rewrite: fix it late:typed");
		await typedHook.entered.promise;
		const phoneHook = t.router.arm("rig:phone");
		await sendTemplate(live, "phone late:phone");
		await phoneHook.entered.promise;

		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Fixed."), say("Templated.")]);
		typedHook.open();
		await t.router.entered(id);
		phoneHook.open();
		await until(() => terminal.session.getFollowUpMessages().length === 1);
		t.router.release(id);
		await typed;
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark)).toEqual([
			["fix it (rewritten)", undefined],
			[`${TEMPLATE_MARKER} phone late:phone`, undefined],
		]);
		await live.close();
	});
});

const ARGS_TEMPLATE = "drv-args";
// biome-ignore lint/suspicious/noTemplateCurlyInString: Pi's own placeholders, which the test means literally.
const ARGS_BODY = "[$1|$2|$@|$ARGUMENTS|${1:-none}|${@:-all}|${@:2}|${@:2:1}|${3:-x}]";

/** A template that uses every placeholder Pi substitutes, and a skill, in the world's agent dir. */
function writeTemplateAndSkill(t: LiveRig): void {
	const { agentDir } = t.world.env;
	writeFileSync(join(agentDir, "prompts", `${ARGS_TEMPLATE}.md`), `---\ndescription: arguments\n---\n${ARGS_BODY}\n`);
	mkdirSync(join(agentDir, "skills", "drv-skill"), { recursive: true });
	writeFileSync(
		join(agentDir, "skills", "drv-skill", "SKILL.md"),
		"---\nname: drv-skill\ndescription: The driver's skill\n---\nDo the thing.\n",
	);
}

describe("what Pi makes of the phone's template or skill names its run", () => {
	test("a template with each kind of placeholder and argument, as Pi substitutes them", async () => {
		const { t, live, id } = await rigs.watched(writeTemplateAndSkill);
		for (const args of ["a b c", '"x y" z', "it's fine", '"say \\"hi\\"" there', '"unclosed a', "", "two\nlines"]) {
			const mark = live.recorder.items.length;
			t.router.script(id, [say("Done.")]);
			const sent = crypto.randomUUID();
			const input = promptInput(args, "start", sent, { attachments: [], command: `prompt:${ARGS_TEMPLATE}` });
			expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
			await live.waitFor("run_finished", () => true, mark);
			expect(usersSince(live, mark).map(([, clientRequestId]) => clientRequestId)).toEqual([sent]);
		}
		await live.close();
	});

	test("a skill with its arguments", async () => {
		const { t, live, id } = await rigs.watched(writeTemplateAndSkill);
		const mark = live.recorder.items.length;
		t.router.script(id, [say("Done.")]);
		const sent = crypto.randomUUID();
		const input = promptInput("carefully", "start", sent, { attachments: [], command: "skill:drv-skill" });
		expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
		await live.waitFor("run_finished", () => true, mark);
		expect(usersSince(live, mark).map(([, clientRequestId]) => clientRequestId)).toEqual([sent]);
		await live.close();
	});
});
