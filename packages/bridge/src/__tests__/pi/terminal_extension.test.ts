/**
 * The extension's own behaviour in a terminal: silent without a bridge, backing off while it is away, and telling the
 * user when the phone runs the session. The class under test is the one the bridge installs; the bridge side is the
 * real link server.
 */

import { describe, expect, jest, spyOn, test } from "bun:test";
import { held, letGo, STREAM, terminal, until, useLinkDirectory, viewed } from "./helpers/link-extension-rig";

const { directory, bridge, bridgeIn } = useLinkDirectory();

describe("without a bridge", () => {
	test("does nothing, says nothing, and throws nothing", async () => {
		const out = spyOn(process.stdout, "write");
		const err = spyOn(process.stderr, "write");
		const t = terminal();
		t.link.begin(t.ctx());
		t.emit({ e: "agent_start", leafId: null });
		t.link.end("quit");
		await letGo();
		expect(out).not.toHaveBeenCalled();
		expect(err).not.toHaveBeenCalled();
		expect(t.notices).toEqual([]);
		out.mockRestore();
		err.mockRestore();
	});

	test("does not connect in a mode that is not the interactive terminal", async () => {
		const registry = await bridge();
		const t = terminal();
		t.link.begin(t.ctx("rpc"));
		await letGo();
		await letGo();
		expect(registry.session("/work/session.jsonl")).toBeUndefined();
		t.link.end("quit");
	});

	test("tries again after 0.5, 1, 2 and 3 s, then every 5 s: a bridge back after a long outage is found within 5 s", async () => {
		jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] } as never);
		const t = terminal();
		t.link.begin(t.ctx());
		jest.advanceTimersByTime(60_000);
		const registry = await bridge();
		await letGo();
		jest.advanceTimersByTime(1_499);
		await letGo();
		await letGo();
		expect(registry.session("/work/session.jsonl")).toBeUndefined();
		jest.advanceTimersByTime(1);
		await held(registry);
		t.link.end("quit");
	});
});

describe("with a bridge", () => {
	test("a session the bridge is running gets one warning, a quiet one none", async () => {
		const running = terminal();
		const registry = await bridge(true);
		running.link.begin(running.ctx());
		await held(registry);
		await until(() => running.notices.length > 0);
		expect(running.notices).toHaveLength(1);
		expect(running.notices[0]).toContain("phone");
		running.link.end("quit");
	});

	test("typing in a session the bridge runs asks in the terminal alone; kept, the text goes back; once the run ends, nothing is asked", async () => {
		const t = terminal();
		const { registry, server } = await bridgeIn(directory(), true);
		const ctx = t.ctx();
		t.link.begin(ctx);
		const session = await held(registry);
		const phone = viewed(session);
		await until(() => t.notices.length > 0);

		t.choose = (options) => options[0];
		expect(await t.link.typed(ctx, "what happened?")).toEqual({ action: "handled" });
		expect(t.asked).toHaveLength(1);
		expect(t.asked[0]).toContain("split it in two");
		expect(t.editor).toEqual(["what happened?"]);

		t.choose = (options) => options[1];
		expect(await t.link.typed(ctx, "send it")).toEqual({ action: "continue" });
		expect(phone.some((event) => event.type === "interaction_requested" || event.type === "notice")).toBe(false);

		server.hosted("terminal-session", false);
		await until(() => Reflect.get(t.link, "phoneRunning") === false);
		expect(await t.link.typed(ctx, "now it is mine")).toEqual({ action: "continue" });
		expect(t.asked).toHaveLength(2);
		t.link.end("quit");
	});

	test("a session nobody runs here gets no warning", async () => {
		const quiet = terminal();
		const registry = await bridge(false);
		quiet.link.begin(quiet.ctx());
		await held(registry);
		await letGo();
		expect(quiet.notices).toEqual([]);
		quiet.link.end("quit");
	});

	test("events lost to a full buffer are replaced by a snapshot, and the bridge goes on from it", async () => {
		const registry = await bridge();
		const t = terminal();
		const ctx = t.ctx();
		t.link.begin(ctx);
		const session = await held(registry);

		t.emit({ e: "agent_start", leafId: null });
		t.emit(STREAM("text_start", 0));
		t.emit({ e: "tool_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });
		const chunk = "x".repeat(60_000);
		for (let i = 0; i < 80; i++) t.emit(STREAM("text_delta", 0, { delta: chunk }));
		await until(() => session.feed.snapshot().tools.length > 0);

		expect(session.feed.snapshot().run).toBeDefined();
		expect(session.feed.snapshot().tools.map((tool) => tool.name)).toEqual(["bash"]);

		t.emit({ e: "agent_settled", aborted: false });
		await until(() => session.feed.snapshot().run === undefined);
		t.link.end("quit");
	});
});
