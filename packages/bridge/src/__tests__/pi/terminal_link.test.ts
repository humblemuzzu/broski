/**
 * A session a terminal `pi` runs, followed live by the phone through the Broski link: the real extension, installed by
 * the bridge and loaded by Pi's own loader into a real Pi session, talking over the real socket to the real adapter.
 */

import { describe, expect, test } from "bun:test";
import { sessionCapabilities } from "../../contract";
import { MODELS, wireIdOf } from "./helpers/pi-world";
import { call, holdAt, say } from "./helpers/scenarios";
import { userTexts, useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

describe("a session a terminal runs", () => {
	test("streams to the phone while it runs: run, thinking, text, tool, end", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		const mark = live.recorder.items.length;
		t.router.script(id, [
			call("read", { path: "README.md" }, { thinking: ["Considering."], text: ["Reading it."] }),
			say("Done reading."),
		]);
		await terminal.session.prompt("read the readme");
		await live.waitFor("run_finished", () => true, mark);

		const events = live.events().slice(mark);
		expect(events.find((event) => event.type === "run_started")).toMatchObject({ trigger: "external" });
		expect(events.some((event) => event.type === "block_delta")).toBe(true);
		expect(events.some((event) => event.type === "tool_started")).toBe(true);
		expect(events.some((event) => event.type === "tool_finished")).toBe(true);
		expect(events.find((event) => event.type === "run_finished")).toMatchObject({ outcome: { kind: "completed" } });
		expect(userTexts(events)).toEqual(["read the readme"]);
		live.assertSettled();
		await live.close();
	});

	test("a phone that attaches mid-run is given the run so far: its finished text, the tool under way", async () => {
		const { t, terminal, id } = await rigs.watched();
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Done.")]);
		const running = terminal.session.prompt("keep going");
		await t.router.entered(id);

		const live = await t.rig.open({ backend: "pi", sessionId: id });
		expect(live.initial.run?.trigger).toBe("external");
		expect(live.initial.tools.map((tool) => tool.name)).toEqual(["driver_hold"]);
		expect(live.initial.run?.items.some((item) => item.kind === "block" && item.text === "Working.")).toBe(true);

		const mark = live.recorder.items.length;
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, mark);
		live.assertSettled();
		await live.close();
	});

	test("a message from the phone starts a run in the terminal, echoed with its id; Stop is the terminal's Esc", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Done.")]);
		const clientRequestId = "11111111-1111-4111-8111-111111111111";
		expect(await live.prompt("do it", "start", clientRequestId)).toEqual({
			status: "accepted",
			disposition: "started",
		});
		await t.router.entered(id);

		const started = await live.waitFor("run_started", () => true, mark);
		expect(started.trigger).toBe("prompt");
		const echoed = await live.waitFor("user_message", (event) => event.text === "do it", mark);
		expect(echoed.clientRequestId).toBe(clientRequestId);

		expect(await live.prompt("not now", "start")).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
		expect(await live.prompt("steer it", "steer")).toEqual({ status: "accepted", disposition: "steered" });
		expect(await live.prompt("later", "queue")).toEqual({ status: "accepted", disposition: "queued" });
		expect(terminal.session.getSteeringMessages()).toEqual(["steer it"]);
		expect(terminal.session.getFollowUpMessages()).toEqual(["later"]);

		expect((await live.control.abort()).status).toBe("accepted");
		const ended = await live.waitFor("run_finished", () => true, mark);
		expect(ended.outcome.kind).toBe("aborted");
		expect(terminals.restored).toEqual(["steer it", "later"]);
		expect(terminal.session.pendingMessageCount).toBe(0);
		expect(
			live
				.events()
				.slice(mark)
				.some((event) => event.type === "input_returned"),
		).toBe(false);
		live.assertSettled();
		await live.close();
	});

	test("a repeated prompt id is answered once, and the terminal runs it once", async () => {
		const { t, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [say("once")]);
		const first = await live.prompt("only once", "start", "22222222-2222-4222-8222-222222222222");
		const again = await live.prompt("only once", "start", "22222222-2222-4222-8222-222222222222");
		expect(again).toEqual(first);
		await live.waitFor("run_finished", () => true, mark);
		expect(userTexts(live.events().slice(mark))).toEqual(["only once"]);
		await live.close();
	});

	test("Stop with no run is accepted and silent", async () => {
		const { live } = await rigs.watched();
		const mark = live.recorder.items.length;
		expect((await live.control.abort()).status).toBe("accepted");
		expect(live.events().slice(mark)).toEqual([]);
		await live.close();
	});

	test("when the terminal quits the session returns to controllable dormant mode, and the phone can keep prompting", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		await terminals.quit();
		await terminals.gone(terminal.file);
		const replaced = await live.waitFor("session_replaced", () => true, mark);
		expect(replaced.session).toEqual(live.ref);
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		expect(live.session.control).toBeDefined();
		expect(t.world.sessionProcesses()).toBe(0);
		expect((await live.control.abort()).status).toBe("accepted");
		expect(
			await live.control.answer({
				interactionId: "missing",
				reply: { kind: "confirm", confirmed: true },
			}),
		).toMatchObject({ status: "rejected", rejection: { code: "not_found" } });

		const afterQuit = live.recorder.items.length;
		t.router.script(id, [say("back on phone")]);
		const run = await live.run("continue from phone");
		expect(run.outcome).toEqual({ kind: "completed" });
		expect(
			live
				.events()
				.slice(afterQuit)
				.some((event) => event.type === "resynced"),
		).toBe(true);
		await live.close();
	});

	test("a session started on the phone, opened in the terminal, and quit in the terminal stays controllable from the phone", async () => {
		const { t, terminals } = await rigs.start();
		const hosted = await t.rig.openNew({});
		const id = hosted.ref.sessionId;
		t.router.script(id, [say("from phone")]);
		await hosted.run("hello phone");
		await t.driver.quiesce();

		const file = t.fileOf(hosted.ref);
		const beforeTerminal = hosted.recorder.items.length;
		const opened = await terminals.open(file);
		await terminals.connected(file);
		await hosted.waitFor("session_replaced", () => true, beforeTerminal);
		expect(sessionCapabilities(hosted.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});

		t.router.script(id, [say("from terminal")]);
		await opened.session.prompt("hello terminal");

		const beforeQuit = hosted.recorder.items.length;
		await terminals.quit();
		await terminals.gone(file);
		await hosted.waitFor("session_replaced", () => true, beforeQuit);
		expect(sessionCapabilities(hosted.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});

		t.router.script(id, [say("phone again")]);
		expect((await hosted.run("after quit")).outcome).toEqual({ kind: "completed" });
		await hosted.close();
	});

	test("a terminal that quits mid-run ends the run on the phone", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		t.router.script(id, [holdAt(t.router.newGate(id), "Working."), say("Done.")]);
		const mark = live.recorder.items.length;
		void terminal.session.prompt("keep going");
		await t.router.entered(id);
		await live.waitFor("tool_started", () => true, mark);

		await terminals.quit();
		const ended = await live.waitFor("run_finished", () => true, mark);
		expect(ended.outcome.kind).toBe("aborted");
		live.assertSettled();
		await live.close();
	});

	test("a terminal that connects while the phone looks at the session takes it over live, and the viewers are told", async () => {
		const { t, terminals } = await rigs.start();
		const first = await terminals.open();
		const id = first.session.sessionManager.getSessionId();
		await terminals.connected(first.file);
		t.router.script(id, [say("pong")]);
		await first.session.prompt("ping");
		await terminals.quit();
		await terminals.gone(first.file);

		const live = await t.rig.open({ backend: "pi", sessionId: id });
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		const mark = live.recorder.items.length;
		const again = await terminals.open(first.file);
		await terminals.connected(first.file);
		await live.waitFor("session_replaced", () => true, mark);
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		t.router.script(id, [say("again")]);
		await again.session.prompt("once more");
		await live.waitFor("run_finished", () => true, mark);
		await live.close();
	});

	test("a compaction in the terminal shows on the phone as one, and ends", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		t.router.script(id, [say("A summary of the exchange.")]);
		await terminal.session.compact();
		await live.waitFor("compaction_finished", () => true, mark);
		const events = live.events().slice(mark);
		expect(events.findIndex((event) => event.type === "compaction_started")).toBeLessThan(
			events.findIndex((event) => event.type === "compaction_finished"),
		);
		expect(live.reduced().compaction).toBeUndefined();
		live.assertSettled();
		await live.close();
	});

	test("a thinking level chosen in the terminal reaches the phone", async () => {
		const { terminal, live } = await rigs.watched();
		const mark = live.recorder.items.length;
		terminal.session.setThinkingLevel("high");
		await live.waitFor("model_changed", (event) => event.thinking === "high", mark);
		await live.close();
	});

	test("the phone can change model, thinking level, and trigger compaction in the terminal", async () => {
		const { t, terminal, live, id } = await rigs.watched();

		const beforeThinking = live.recorder.items.length;
		expect(await live.control.setThinking("high")).toEqual({ status: "accepted" });
		await live.waitFor("model_changed", (event) => event.thinking === "high", beforeThinking);
		expect(terminal.session.thinkingLevel).toBe("high");

		const beforeModel = live.recorder.items.length;
		expect(await live.control.setModel(wireIdOf(MODELS.plain))).toEqual({ status: "accepted" });
		await live.waitFor("model_changed", (event) => event.modelId === wireIdOf(MODELS.plain), beforeModel);
		expect(terminal.session.model?.id).toBe(MODELS.plain);
		expect(await live.control.setThinking("high")).toMatchObject({
			status: "rejected",
			rejection: { code: "invalid_input" },
		});
		expect(await live.control.setModel("scripted/no-such-model")).toMatchObject({
			status: "rejected",
			rejection: { code: "not_found" },
		});

		const beforeCompact = live.recorder.items.length;
		expect(await live.control.compact?.("Keep decisions.")).toEqual({ status: "accepted" });
		await live.waitFor("compaction_finished", () => true, beforeCompact);
		expect(live.reduced().compaction).toBeUndefined();

		const beforeBusy = live.recorder.items.length;
		const gate = t.router.newGate(id);
		t.router.script(id, [holdAt(gate, "Busy."), say("Done.")]);
		const running = terminal.session.prompt("hold it");
		await t.router.entered(id);
		expect(await live.control.compact?.(undefined)).toMatchObject({
			status: "rejected",
			rejection: { code: "busy" },
		});
		t.router.release(id);
		await running;
		await live.waitFor("run_finished", () => true, beforeBusy);
		live.assertSettled();
		await live.close();
	});

	test("a name given in the terminal reaches the session list", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		terminal.session.setSessionName("Named in the terminal");
		await t.catalog.waitFor(
			(items) =>
				items.find(
					(event) =>
						event.type === "session_updated" &&
						event.summary.session.sessionId === id &&
						event.summary.title?.text === "Named in the terminal",
				),
			"the new name in the list",
		);
		await live.close();
	});
});
