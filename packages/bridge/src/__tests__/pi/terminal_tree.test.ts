/**
 * `/tree` in a terminal moves the session's leaf in that `pi` alone: Pi writes nothing for a move without a summary
 * (pi-coding-agent 1.10.0 `dist/core/session-manager.js:1202-1215`, `dist/core/agent-session.js:3542-3550`), so the file's
 * last entry still ends the branch the terminal left. The link extension (v11) tells the bridge where the leaf went, and
 * the phone shows that branch until the terminal writes again, and names the leaf a compaction starts at, so the phone
 * keeps showing it while the compaction runs. An older extension says nothing, and the phone shows the file's last
 * entry, as it always did.
 */

import { describe, expect, test } from "bun:test";
import type { Socket } from "node:net";
import type { SessionRef } from "../../contract";
import { dial, directoryOf, hello, STATE } from "./helpers/link-client";
import type { LiveRig } from "./helpers/live-rig";
import { say } from "./helpers/scenarios";
import type { Terminal } from "./helpers/terminal-rig";
import { useTerminalRigs } from "./helpers/terminal-rigs";
import { useWatchdog } from "./helpers/use-watchdog";
import { until } from "./host_rig";

useWatchdog();
const rigs = useTerminalRigs();

async function shownTexts(t: LiveRig, sessionId: string): Promise<string[]> {
	const ref: SessionRef = { backend: "pi", sessionId };
	const page = await t.backend.readTranscript(ref, { limit: 50 });
	if (page.status !== "accepted") throw new Error(page.rejection.message);
	return page.page.items
		.flatMap((item) => (item.kind === "user_message" ? [item.text] : item.kind === "tool_call" ? [item.name] : []))
		.reverse();
}

async function showing(t: LiveRig, sessionId: string, texts: readonly string[]): Promise<void> {
	let shown: string[] = [];
	const look = async () => {
		shown = await shownTexts(t, sessionId);
	};
	await until(
		() => JSON.stringify(shown) === JSON.stringify(texts),
		`the phone to show ${texts.join(", ")}`,
		5_000,
		look,
	).catch(() => {
		throw new Error(`the phone shows ${JSON.stringify(shown)}, not ${JSON.stringify(texts)}`);
	});
}

/** After "ping": a branch "two", then back to "pong" and a branch "one", which the file ends with. */
async function twoBranches(t: LiveRig, terminal: Terminal, id: string): Promise<{ fork: string; two: string }> {
	const manager = terminal.session.sessionManager;
	const fork = manager.getLeafId();
	t.router.script(id, [say("reply two"), say("reply one")]);
	await terminal.session.prompt("two");
	const two = manager.getLeafId();
	if (fork === null || two === null) throw new Error("the terminal's session has no leaf");
	await terminal.session.navigateTree(fork);
	await terminal.session.prompt("one");
	return { fork, two };
}

describe("a terminal moving in its session's tree", () => {
	test("the phone shows the branch the terminal moved to, and the views are told", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const { fork, two } = await twoBranches(t, terminal, id);
		await showing(t, id, ["ping", "one"]);

		const mark = live.recorder.items.length;
		await terminal.session.navigateTree(two);
		await showing(t, id, ["ping", "two"]);
		await live.waitFor("resynced", () => true, mark);

		await terminal.session.navigateTree(fork);
		await showing(t, id, ["ping"]);
		await live.close();
	});

	test("what the terminal writes after the move ends the branch shown again, a ! command too, until it moves back", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const { two } = await twoBranches(t, terminal, id);
		await terminal.session.navigateTree(two);
		await showing(t, id, ["ping", "two"]);
		await terminal.session.executeBash("echo hi");
		await showing(t, id, ["ping", "two", "bash"]);
		t.router.script(id, [say("reply three")]);
		await terminal.session.prompt("three");
		await showing(t, id, ["ping", "two", "bash", "three"]);

		const mark = live.recorder.items.length;
		await terminal.session.navigateTree(two);
		await showing(t, id, ["ping", "two"]);
		await live.waitFor("resynced", () => true, mark);
		await live.close();
	});

	test("a compaction of the idle terminal keeps the last exchange in view while it runs", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		await showing(t, id, ["ping"]);
		const summary = t.router.holdSummaries();
		const compacted = terminal.session.compact();
		await summary.entered.promise;
		await live.waitFor("compaction_started");
		expect(await shownTexts(t, id)).toEqual(["ping"]);

		summary.open();
		await compacted;
		await live.waitFor("compaction_finished");
		await showing(t, id, ["ping"]);
		await live.close();
	});

	test("a compaction after a move keeps the branch the terminal moved to in view while it runs", async () => {
		const { t, terminal, live, id } = await rigs.watched();
		const { two } = await twoBranches(t, terminal, id);
		await terminal.session.navigateTree(two);
		await showing(t, id, ["ping", "two"]);
		const summary = t.router.holdSummaries();
		const compacted = terminal.session.compact();
		await summary.entered.promise;
		await live.waitFor("compaction_started");
		expect(await shownTexts(t, id)).toEqual(["ping", "two"]);

		summary.open();
		await compacted;
		await live.waitFor("compaction_finished");
		await showing(t, id, ["ping", "two"]);
		await live.close();
	});

	test("an extension older than v11 says nothing of a move or a compaction's leaf: the phone reads the file as before", async () => {
		const { t, terminals } = await rigs.start();
		const terminal = await terminals.open();
		const id = terminal.session.sessionManager.getSessionId();
		await terminals.connected(terminal.file);
		t.router.script(id, [say("pong")]);
		await terminal.session.prompt("ping");
		const { two } = await twoBranches(t, terminal, id);
		await terminal.session.navigateTree(two);
		const leafId = terminal.session.sessionManager.getLeafId();
		await terminals.quit();
		await terminals.gone(terminal.file);

		const sockets: Socket[] = [];
		try {
			const client = await dial(directoryOf(t), sockets);
			const session = { file: terminal.file, id, cwd: t.cwd };
			client.send(hello(t, { pid: process.pid, extension: "10", session }, terminal.file));
			expect(await client.next()).toMatchObject({ t: "welcome" });
			client.send({ t: "snapshot", reason: "connect", state: { ...STATE, leafId } });
			const registry = t.world.parts.terminal.registry;
			await until(() => registry.session(terminal.file) !== undefined, "the v10 terminal to be held");
			expect(await shownTexts(t, id)).toEqual(["ping", "one"]);
			expect(registry.session(terminal.file)?.feed.row()).toEqual({ status: "idle" });

			client.send({ t: "event", event: { e: "compaction_start", reason: "manual" } });
			await until(() => registry.session(terminal.file)?.feed.row().cut !== undefined, "the compaction's run");
			expect(registry.session(terminal.file)?.feed.row().cut).toEqual({ leafEntryId: leafId });
		} finally {
			for (const socket of sockets) socket.destroy();
		}
	});
});
