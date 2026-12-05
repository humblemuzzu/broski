/**
 * Auto-promotion of a watch-only Claude Code view (`terminal/promotable-view.ts`): while a terminal `claude` holds
 * the session the view is watch-only with answerable asks; once that terminal exits, the view flushes the tail,
 * promotes to controllable dormant-hosted mode (`resynced` + `session_replaced`), and revives lazily on the phone's
 * next action — or switches back to watch-only if a terminal opens the session again first.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { StoredSession } from "../../../backends/claude-code/ports";
import type { TerminalPresenceEvent } from "../../../backends/claude-code/ports/terminal";
import {
	dormantClaudeSnapshot,
	openPromotableWatch,
	type PromotableWatchDeps,
} from "../../../backends/claude-code/terminal/promotable-view";
import {
	emptySnapshot,
	type OpenSession,
	type SessionControl,
	type SessionRef,
	type SessionSink,
	type SinkRecord,
	sessionCapabilities,
} from "../../../contract";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";

let home: ClaudeHome | undefined;

afterEach(() => {
	home?.cleanup();
	home = undefined;
});

function fakeControl(prompts: string[]): SessionControl {
	return {
		prompt: async (input) => {
			prompts.push(input.text);
			return { status: "accepted", disposition: "started" };
		},
		abort: async () => ({ status: "accepted" }),
		answer: async () => ({ status: "accepted" }),
		setModel: async () => ({ status: "accepted" }),
		setThinking: async () => ({ status: "accepted" }),
		setMode: async () => ({ status: "accepted" }),
		compact: async () => ({ status: "accepted" }),
		cancelQueued: async () => ({ status: "accepted" }),
	};
}

interface RigOptions {
	readonly cwd: string;
	readonly model: string | undefined;
	/** Whether a terminal holds the session at the open. */
	readonly terminalActive: boolean;
	/** False: a hosted CLI must not be started, and the open of one is refused. */
	readonly hosts: boolean;
}

/** What the view's world saw: the opens, flushes and closes, the prompts a hosted CLI took, the records. */
interface Seen {
	readonly counts: { flushed: number; watchOpens: number; watchClosed: number; hostedOpens: number };
	readonly prompts: string[];
	readonly records: SinkRecord[];
}

/** A promotable view's world: its terminal's presence, what it opened, flushed and closed, and the prompts it hosted. */
function promotableRig(options: RigOptions) {
	const ref: SessionRef = { backend: "claude-code", sessionId: crypto.randomUUID() };
	const stored = storedIn(options.cwd, ref.sessionId);
	const seen: Seen = {
		counts: { flushed: 0, watchOpens: 0, watchClosed: 0, hostedOpens: 0 },
		prompts: [],
		records: [],
	};
	const terminal = {
		active: options.terminalActive,
		listener: undefined as ((event: TerminalPresenceEvent) => void) | undefined,
	};
	const deps: PromotableWatchDeps = {
		...viewOpeners(ref, options, seen),
		ref,
		watchPresence: (cb) => {
			terminal.listener = cb;
			return () => {
				terminal.listener = undefined;
			};
		},
		finishExited: async () => {
			seen.counts.flushed += 1;
		},
		isTerminalActive: async () => terminal.active,
		locate: async () => stored,
		dormantSnapshot: async () => dormantClaudeSnapshot(options.model),
		now: () => 1_000,
	};
	const sink: SessionSink = { emit: (record) => seen.records.push(record) };
	return {
		...seen,
		/** The terminal opens the session again, or lets it go. */
		presence: async (active: boolean) => {
			terminal.active = active;
			terminal.listener?.(active ? "active" : "idle");
			await Bun.sleep(20);
		},
		open: async (mode?: "dormant") => {
			const opened = await openPromotableWatch(deps, stored, sink, mode);
			if (opened.status !== "accepted") throw new Error(`the open was refused: ${opened.rejection.message}`);
			return opened.session;
		},
	};
}

function storedIn(cwd: string, sessionId: string): StoredSession {
	return { sessionId, cwd, path: join(cwd, `${sessionId}.jsonl`), origin: "external", lastModified: Date.now() };
}

/** The watch-only view and the hosted session the promotable view switches between, counted as they open and close. */
function viewOpeners(
	ref: SessionRef,
	options: RigOptions,
	{ counts, prompts }: Seen,
): Pick<PromotableWatchDeps, "openWatch" | "openHosted"> {
	const watched: OpenSession = {
		session: ref,
		snapshot: emptySnapshot,
		answer: async () => ({ status: "accepted" }),
		close: async () => {
			counts.watchClosed += 1;
		},
	};
	const hosted: OpenSession = {
		session: ref,
		snapshot: () => dormantClaudeSnapshot(options.model),
		control: fakeControl(prompts),
		close: async () => {},
	};
	return {
		openWatch: async () => {
			counts.watchOpens += 1;
			return { status: "accepted", snapshot: emptySnapshot(), session: watched };
		},
		openHosted: async () => {
			if (!options.hosts)
				return { status: "rejected", rejection: { code: "backend_error", message: "should not spawn" } };
			counts.hostedOpens += 1;
			return { status: "accepted", session: hosted, snapshot: hosted.snapshot() };
		},
	};
}

const promptOf = (text: string) => ({
	clientRequestId: crypto.randomUUID(),
	mode: "start" as const,
	text,
	attachments: [],
});

describe("PromotableWatchView", () => {
	test("promotes watch-only -> dormant on terminal exit, revives hosted on prompt, and obeys single-answer-path rule", async () => {
		home = createClaudeHome();
		const rig = promotableRig({ cwd: home.projectDir, model: "claude-sonnet-4-6", terminalActive: true, hosts: true });
		const session = await rig.open();
		expect(sessionCapabilities(session)).toEqual({
			controllable: false,
			compact: false,
			cancelQueued: false,
			stopTask: false,
			answer: true,
		});
		expect(session.answer).toBeDefined();
		expect(session.control).toBeUndefined();

		await rig.presence(false);
		expect(rig.counts).toMatchObject({ flushed: 1, watchClosed: 1, hostedOpens: 0 });
		expect(rig.records.map((r) => r.event.type)).toEqual(["resynced", "session_replaced"]);
		expect(sessionCapabilities(session)).toEqual({
			controllable: true,
			compact: true,
			cancelQueued: true,
			stopTask: true,
			answer: true,
		});
		expect(session.answer).toBeUndefined();
		expect(session.snapshot().modelId).toBe("claude-sonnet-4-6");

		expect(await session.control?.abort()).toEqual({ status: "accepted" });
		expect(rig.counts.hostedOpens).toBe(0);

		const sent = await session.control?.prompt(promptOf("continue from phone"));
		expect(sent).toEqual({ status: "accepted", disposition: "started" });
		expect(rig.counts.hostedOpens).toBe(1);
		expect(rig.prompts).toEqual(["continue from phone"]);
		await session.close();
	});

	test("returns to watch-only when a terminal re-enters while dormant, and stays watch-only when cwd is gone", async () => {
		home = createClaudeHome();
		const subdir = join(home.projectDir, "ephemeral");
		mkdirSync(subdir);
		const rig = promotableRig({ cwd: subdir, model: undefined, terminalActive: true, hosts: false });
		const session = await rig.open();

		await rig.presence(false);
		expect(sessionCapabilities(session).controllable).toBe(true);

		await rig.presence(true);
		expect(sessionCapabilities(session).controllable).toBe(false);
		expect(session.answer).toBeDefined();

		rmSync(subdir, { recursive: true, force: true });
		await rig.presence(false);
		expect(sessionCapabilities(session).controllable).toBe(false);
		await session.close();
	});

	test("starts controllable in dormant mode for an idle terminal, watches when active, and promotes back on idle", async () => {
		home = createClaudeHome();
		const rig = promotableRig({ cwd: home.projectDir, model: "sonnet", terminalActive: false, hosts: true });
		const session = await rig.open("dormant");
		expect(sessionCapabilities(session).controllable).toBe(true);
		expect(rig.counts).toMatchObject({ watchOpens: 0, hostedOpens: 0 });

		await rig.presence(true);
		expect(sessionCapabilities(session).controllable).toBe(false);
		expect(rig.counts.watchOpens).toBe(1);

		await rig.presence(false);
		expect(sessionCapabilities(session).controllable).toBe(true);

		const sent = await session.control?.prompt(promptOf("pick up after idle terminal"));
		expect(sent).toEqual({ status: "accepted", disposition: "started" });
		expect(rig.counts.hostedOpens).toBe(1);
		expect(rig.prompts).toEqual(["pick up after idle terminal"]);
		await session.close();
	});
});
