/**
 * A terminal for the link extension's own tests: the extension's `Link` (the class the bridge installs) over a stand-in
 * of the `pi` and `ctx` it is given, and the real link server as the bridge, in a directory of the test's own
 * (`$BROSKI_PI_LINK_DIR`).
 */

import { afterEach, beforeEach, jest } from "bun:test";
import { copyFileSync, mkdtempSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Link } from "../../../backends/pi/terminal/extension/link";
import { KEY_FILE, SOCKET_FILE, TerminalLinkServer } from "../../../backends/pi/terminal/link-server";
import { TerminalRegistry, type TerminalSession } from "../../../backends/pi/terminal/registry";
import type { AgentEvent } from "../../../contract";

export const STREAM = (type: string, contentIndex: number, extra: object = {}) => ({
	e: "stream" as const,
	ev: { type, contentIndex, ...extra },
});

export interface Terminal {
	readonly link: Link;
	readonly notices: string[];
	/** The titles the terminal's own `select` was asked, and what each answers. */
	readonly asked: string[];
	choose: (options: readonly string[]) => string | undefined;
	/** What was put back into the terminal's editor. */
	readonly editor: string[];
	ctx(mode?: string): ExtensionContext;
	/** Emits `event`, with Pi's idle flag as Pi keeps it: busy from a run's start until it settles. */
	emit(event: Parameters<Link["emit"]>[1]): void;
}

export function terminal(): Terminal {
	const notices: string[] = [];
	const asked: string[] = [];
	const editor: string[] = [];
	let idle = true;
	const pi = { getThinkingLevel: () => "off", sendUserMessage: () => {} } as unknown as ExtensionAPI;
	const ctx = (mode = "tui"): ExtensionContext =>
		({
			mode,
			cwd: "/work",
			isIdle: () => idle,
			abort: () => {},
			model: undefined,
			ui: {
				notify: (text: string) => notices.push(text),
				select: async (title: string, options: string[]) => {
					asked.push(title);
					return shown.choose(options);
				},
				confirm: async () => false,
				input: async () => undefined,
				setEditorText: (text: string) => editor.push(text),
			},
			sessionManager: {
				getSessionFile: () => "/work/session.jsonl",
				getSessionId: () => "terminal-session",
				getSessionName: () => undefined,
				getLeafId: () => null,
				getEntries: () => [],
			},
		}) as unknown as ExtensionContext;
	const link = new Link(pi);
	const shown: Terminal = {
		link,
		notices,
		asked,
		choose: () => undefined,
		editor,
		ctx,
		emit: (event) => {
			if (event.e === "agent_start") idle = false;
			if (event.e === "agent_settled") idle = true;
			link.emit(ctx(), event);
		},
	};
	return shown;
}

export interface Bridge {
	readonly registry: TerminalRegistry;
	readonly server: TerminalLinkServer;
	stop(): Promise<void>;
}

export interface LinkDirectory {
	/** The extension's link directory for the test under way. */
	readonly directory: () => string;
	/** Run after the test, last first. */
	readonly stops: (() => void | Promise<void>)[];
	/** A bridge listening in the test's directory; `busy`: it says the phone runs the session. */
	bridge(busy?: boolean): Promise<TerminalRegistry>;
	bridgeIn(where: string, busy?: boolean): Promise<Bridge>;
	/**
	 * The extension's socket and key in the test's directory, its connections passed on to a bridge in another
	 * directory, so a test can break them while both ends live: `cut()` destroys every connection made so far.
	 */
	relayTo(bridgeDirectory: string): Promise<{ cut: () => void }>;
}

/** Call once at the top of a test file: a fresh link directory per test, and what the test started stopped after it. */
export function useLinkDirectory(): LinkDirectory {
	let directory = "";
	let saved: string | undefined;
	const stops: (() => void | Promise<void>)[] = [];
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "broski-link-ext-"));
		saved = process.env.BROSKI_PI_LINK_DIR;
		process.env.BROSKI_PI_LINK_DIR = directory;
	});
	afterEach(async () => {
		jest.useRealTimers();
		if (saved === undefined) delete process.env.BROSKI_PI_LINK_DIR;
		else process.env.BROSKI_PI_LINK_DIR = saved;
		for (const stop of stops.splice(0).reverse()) await stop();
	});
	const bridgeIn = async (where: string, busy = false): Promise<Bridge> => {
		const registry = new TerminalRegistry();
		const server = new TerminalLinkServer({
			directory: where,
			registry,
			now: Date.now,
			busy: () => busy,
			changed: () => {},
		});
		await server.start();
		stops.push(() => server.stop());
		return { registry, server, stop: () => server.stop() };
	};
	const relayTo = async (bridgeDirectory: string): Promise<{ cut: () => void }> => {
		copyFileSync(join(bridgeDirectory, KEY_FILE), join(directory, KEY_FILE));
		const pairs: Socket[][] = [];
		const relay = createServer((near) => {
			const far = createConnection(join(bridgeDirectory, SOCKET_FILE));
			near.on("error", () => far.destroy());
			far.on("error", () => near.destroy());
			near.pipe(far).pipe(near);
			pairs.push([near, far]);
		});
		const cut = () => {
			for (const pair of pairs.splice(0)) for (const socket of pair) socket.destroy();
		};
		await new Promise<void>((resolve) => relay.listen(join(directory, SOCKET_FILE), resolve));
		stops.push(() => {
			cut();
			return new Promise<void>((resolve) => relay.close(() => resolve()));
		});
		return { cut };
	};
	return {
		directory: () => directory,
		stops,
		bridge: async (busy = false) => (await bridgeIn(directory, busy)).registry,
		bridgeIn,
		relayTo,
	};
}

export function viewed(session: TerminalSession): AgentEvent[] {
	const events: AgentEvent[] = [];
	session.feed.live.attach({ emit: (record) => events.push(record.event) });
	return events;
}

export const blockTexts = (session: TerminalSession) => session.feed.snapshot().blocks.map((block) => block.text);
export const toolNames = (session: TerminalSession) => session.feed.snapshot().tools.map((tool) => tool.name);

export function held(registry: TerminalRegistry): Promise<TerminalSession> {
	const path = "/work/session.jsonl";
	const present = registry.session(path);
	if (present) return Promise.resolve(present);
	return new Promise((resolve) => {
		const stop = registry.watch(path, (session) => {
			if (!session) return;
			stop();
			resolve(session);
		});
	});
}

export const letGo = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function until(done: () => boolean): Promise<void> {
	const deadline = Date.now() + 4_000;
	while (!done()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await letGo();
	}
}
