/**
 * The rigs a terminal-link test starts (a bridge with Pi's terminal link, and terminal `pi` sessions on it), ended after
 * each test, and the session most tests begin from.
 */

import { afterEach } from "bun:test";
import type { AgentEvent } from "../../../contract";
import type { LiveSession } from "../../../contract/testing/conformance-harness";
import { LiveRig } from "./live-rig";
import { say } from "./scenarios";
import { type Terminal, TerminalRig } from "./terminal-rig";

export interface TerminalRigs {
	readonly t: LiveRig;
	readonly terminals: TerminalRig;
}

export interface Watched extends TerminalRigs {
	readonly terminal: Terminal;
	readonly live: LiveSession;
	readonly id: string;
}

/** Call once at the top of a test file. */
export function useTerminalRigs(): {
	start(): Promise<TerminalRigs>;
	watched(prepare?: (t: LiveRig) => void): Promise<Watched>;
} {
	let started: TerminalRigs | undefined;
	afterEach(async () => {
		await started?.terminals.quit();
		await started?.t.dispose();
		started = undefined;
	});
	const start = async (): Promise<TerminalRigs> => {
		const t = await LiveRig.create({ link: true });
		started = { t, terminals: new TerminalRig(t) };
		return started;
	};
	/**
	 * A terminal session with one finished exchange, so its file exists, and the phone looking at it; `prepare` changes
	 * the world before the terminal starts.
	 */
	const watched = async (prepare?: (t: LiveRig) => void): Promise<Watched> => {
		const { t, terminals } = await start();
		prepare?.(t);
		const terminal = await terminals.open();
		const id = terminal.session.sessionManager.getSessionId();
		await terminals.connected(terminal.file);
		t.router.script(id, [say("pong")]);
		await terminal.session.prompt("ping");
		const live = await t.rig.open({ backend: "pi", sessionId: id });
		return { t, terminals, terminal, live, id };
	};
	return { start, watched };
}

export function userTexts(events: readonly AgentEvent[]): string[] {
	return events.flatMap((event) => (event.type === "user_message" ? [event.text] : []));
}
