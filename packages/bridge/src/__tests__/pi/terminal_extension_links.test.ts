/**
 * The extension's link to a bridge that comes and goes: a run under way when a bridge comes back is shown from the
 * snapshot, a link that breaks while both ends live loses nothing, and a bridge that stops reading never makes the
 * extension's buffer grow past its bound. The class under test is the one the bridge installs; the bridge side is the
 * real link server.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY_FILE, SOCKET_FILE } from "../../backends/pi/terminal/link-server";
import {
	blockTexts,
	held,
	letGo,
	STREAM,
	terminal,
	toolNames,
	until,
	useLinkDirectory,
	viewed,
} from "./helpers/link-extension-rig";

const { directory, stops, bridge, bridgeIn, relayTo } = useLinkDirectory();

describe("a bridge that goes away and comes back", () => {
	test("a run that started while it was away is running when it is back, with its text and its tool", async () => {
		const t = terminal();
		t.link.begin(t.ctx());
		t.emit({ e: "agent_start", leafId: null });
		t.emit(STREAM("text_start", 0));
		t.emit(STREAM("text_delta", 0, { delta: "Hel" }));
		t.emit(STREAM("text_delta", 0, { delta: "lo" }));
		t.emit({ e: "tool_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });

		const session = await held(await bridge());
		expect(session.feed.snapshot().run).toBeDefined();
		expect(blockTexts(session)).toEqual(["Hello"]);
		expect(toolNames(session)).toEqual(["bash"]);

		t.emit({ e: "agent_settled", aborted: false });
		await until(() => session.feed.snapshot().run === undefined);
		t.link.end("quit");
	});

	test("a run that ended while it was away is not running when it is back", async () => {
		const first = await bridgeIn(directory());
		const t = terminal();
		t.link.begin(t.ctx());
		const before = await held(first.registry);
		t.emit({ e: "agent_start", leafId: null });
		t.emit({ e: "tool_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });
		await until(() => toolNames(before).length === 1);
		await first.stop();

		t.emit({ e: "tool_end", toolCallId: "call-1", toolName: "bash", result: {}, isError: false });
		t.emit({ e: "agent_settled", aborted: false });
		const after = await held(await bridge());
		expect(after.feed.snapshot().run).toBeUndefined();
		expect(after.feed.row().status).toBe("idle");
		t.link.end("quit");
	});
});

describe("a link that breaks while both ends live", () => {
	test("the phone sees no abort, and the run goes on from what happened meanwhile", async () => {
		const bridgeDirectory = mkdtempSync(join(tmpdir(), "broski-link-far-"));
		const { registry } = await bridgeIn(bridgeDirectory);
		const relay = await relayTo(bridgeDirectory);
		const t = terminal();
		t.link.begin(t.ctx());
		const session = await held(registry);
		const events = viewed(session);
		t.emit({ e: "agent_start", leafId: null });
		t.emit(STREAM("text_start", 0));
		t.emit(STREAM("text_delta", 0, { delta: "Hel" }));
		t.emit({ e: "tool_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });
		await until(() => toolNames(session).length === 1 && blockTexts(session).join("") === "Hel");
		const runId = session.feed.snapshot().run?.runId;

		relay.cut();
		t.emit(STREAM("text_delta", 0, { delta: "lo" }));
		t.emit({ e: "tool_start", toolCallId: "call-2", toolName: "read", args: { path: "README.md" } });
		await until(() => toolNames(session).includes("read"));

		expect(registry.session("/work/session.jsonl")).toBe(session);
		expect(session.feed.snapshot().run?.runId).toBe(runId);
		expect(blockTexts(session)).toEqual(["Hello"]);
		expect(toolNames(session)).toEqual(["bash", "read"]);
		expect(events.some((event) => event.type === "run_finished" || event.type === "notice")).toBe(false);

		t.emit({ e: "agent_settled", aborted: false });
		await until(() => events.some((event) => event.type === "run_finished"));
		expect(events.at(-1)).toMatchObject({ type: "run_finished", runId, outcome: { kind: "completed" } });
		t.link.end("quit");
	});
});

describe("a bridge that stops reading", () => {
	let server: Server;
	let peer: Socket | undefined;
	let received = 0;
	const order: (number | "resync")[] = [];

	function take(line: string): void {
		const frame = JSON.parse(line);
		if (frame.t === "snapshot" && frame.reason === "resync") order.push("resync");
		const delta = frame.event?.ev?.delta;
		if (typeof delta === "string") order.push(Number(delta.slice(0, 3)));
	}

	beforeEach(async () => {
		received = 0;
		order.length = 0;
		peer = undefined;
		server = createServer((socket) => {
			peer = socket;
			socket.setEncoding("utf8");
			let greeted = false;
			let pending = "";
			socket.on("data", (data: string) => {
				received += data.length;
				pending += data;
				for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
					take(pending.slice(0, end));
					pending = pending.slice(end + 1);
				}
				if (greeted) return;
				greeted = true;
				socket.write(`${JSON.stringify({ t: "welcome", running: false })}\n`);
				socket.pause();
			});
			socket.on("error", () => {});
		});
		await new Promise<void>((resolve) => server.listen(join(directory(), SOCKET_FILE), resolve));
		stops.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		await Bun.write(join(directory(), KEY_FILE), "k".repeat(64));
	});

	test("the buffer stays bounded, the surplus is dropped, and a snapshot comes before anything after the gap", async () => {
		const t = terminal();
		const ctx = t.ctx();
		t.link.begin(ctx);
		await until(() => peer !== undefined);
		t.emit({ e: "agent_start", leafId: null });
		await letGo();
		await letGo();

		const rounds = 40;
		const size = 400_000;
		for (let round = 0; round < rounds; round++) {
			t.emit(STREAM("text_delta", 0, { delta: String(round).padStart(3, "0").padEnd(size, "y") }));
			if (round % 4 === 3) await letGo();
		}
		t.emit(STREAM("text_delta", 0, { delta: String(rounds).padStart(3, "0") }));
		await letGo();
		peer?.resume();
		await until(() => order.includes("resync"));

		const before = order.slice(0, order.indexOf("resync"));
		expect(before).toEqual(before.map((_, index) => index));
		expect(before.length).toBeLessThan(rounds);
		expect(received).toBeLessThan(rounds * size);
		t.link.end("quit");
	});
});
