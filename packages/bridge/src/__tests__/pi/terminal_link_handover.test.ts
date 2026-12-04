/**
 * A session the phone and a terminal `pi` pass between them through the Broski link: whoever holds it runs it, a run
 * under way is never cut, and the one who lets go can take it back.
 */

import { describe, expect, test } from "bun:test";
import { sessionCapabilities } from "../../contract";
import { holdAt, say } from "./helpers/scenarios";
import { userTexts, useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";

useWatchdog();
const rigs = useTerminalRigs();

describe("a session a terminal and the phone pass between them", () => {
	test("a session never hosted while a terminal holds it: opening it afterwards is the terminal's", async () => {
		const { t, terminals } = await rigs.start();
		const terminal = await terminals.open();
		const id = terminal.session.sessionManager.getSessionId();
		await terminals.connected(terminal.file);
		t.router.script(id, [say("pong")]);
		await terminal.session.prompt("ping");
		const sessionStarts = t.router.starts(id);

		const live = await t.rig.open({ backend: "pi", sessionId: id });
		expect(t.router.starts(id)).toBe(sessionStarts);
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		await live.close();
	});

	test("a terminal that starts a new session leaves the old one controllable and is followed in the new one", async () => {
		const { t, terminals, terminal, live, id } = await rigs.watched();
		const mark = live.recorder.items.length;
		await terminal.runtime.newSession();
		const fresh = terminal.runtime.session;
		const freshFile = fresh.sessionManager.getSessionFile() ?? "";
		const freshId = fresh.sessionManager.getSessionId();
		expect(freshId).not.toBe(id);

		await terminals.gone(terminal.file);
		await live.waitFor("session_replaced", () => true, mark);
		expect(sessionCapabilities(live.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		await terminals.connected(freshFile);
		t.router.script(freshId, [say("in the new one")]);
		await fresh.prompt("hello there");
		const next = await t.rig.open({ backend: "pi", sessionId: freshId });
		expect(sessionCapabilities(next.session).controllable).toBe(true);
		const nextMark = next.recorder.items.length;
		t.router.script(freshId, [say("and again")]);
		await fresh.prompt("once more");
		await next.waitFor("run_finished", () => true, nextMark);
		expect(userTexts(next.events().slice(nextMark))).toEqual(["once more"]);
		await next.close();
		await live.close();
	});

	test("a session the phone left idle gives way to a terminal that opens it", async () => {
		const { t, terminals } = await rigs.start();
		const hosted = await t.rig.openNew({});
		t.router.script(hosted.ref.sessionId, [say("hosted reply")]);
		const mark = hosted.recorder.items.length;
		await hosted.prompt("from the phone");
		await hosted.waitFor("run_finished", () => true, mark);
		await t.driver.quiesce();
		expect(hosted.session.control).toBeDefined();

		const file = t.fileOf(hosted.ref);
		const sinceTerminal = hosted.recorder.items.length;
		const opened = await terminals.open(file);
		await terminals.connected(file);
		await hosted.waitFor("session_replaced", () => true, sinceTerminal);
		t.router.script(hosted.ref.sessionId, [say("terminal reply")]);
		await opened.session.prompt("from the terminal");
		const replaced = await t.rig.open({ backend: "pi", sessionId: hosted.ref.sessionId });
		expect(sessionCapabilities(replaced.session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		expect(userTexts(replaced.events())).toEqual([]);
		await replaced.close();
		await hosted.close();
	});

	test("a session the phone runs keeps its run while a terminal opens it, and gives way to the terminal once the run ends", async () => {
		const { t, terminals } = await rigs.start();
		const hosted = await t.rig.openNew({});
		const gate = t.router.newGate(hosted.ref.sessionId);
		t.router.script(hosted.ref.sessionId, [holdAt(gate, "Working."), say("Done.")]);
		const mark = hosted.recorder.items.length;
		await hosted.prompt("from the phone");
		await hosted.waitFor("tool_started", () => true, mark);

		const file = t.fileOf(hosted.ref);
		const sinceTerminal = hosted.recorder.items.length;
		await terminals.open(file);
		await terminals.connected(file);
		expect(t.world.parts.hosts.isBusy(hosted.ref.sessionId)).toBe(true);
		const meanwhile = hosted.events().slice(sinceTerminal);
		expect(meanwhile.some((event) => event.type === "session_replaced")).toBe(false);

		t.router.release(hosted.ref.sessionId);
		await hosted.waitFor("run_finished", () => true, sinceTerminal);
		await hosted.waitFor("session_replaced", () => true, sinceTerminal);
		await t.driver.quiesce();
		expect(t.world.sessionProcesses()).toBe(0);
		await hosted.close();
	});
});
