/**
 * The `TerminalWatch` `backend.ts` builds (D28): a session another process writes opens watch-only, never resumed. The
 * CLI's register of running processes is what says another process writes it (`cli-processes.ts`).
 */

import { join } from "node:path";
import { CLOSED, rejected } from "../../../adapter-kit/rejections";
import type { InteractionAnswer, OpenSession, SessionId, SessionRef, SessionStatus } from "../../../contract";
import type { TerminalDeps } from "../ports/deps";
import type { TerminalPresenceEvent, TerminalWatch } from "../ports/terminal";
import { CliProcesses } from "./cli-processes";
import { createHookAsks } from "./hook-asks";
import { TerminalSessions } from "./terminal-sessions";
import type { WatchedSession } from "./watch-session";

/** A turn is under way: the process works, or waits on its person. */
function underWay(status: SessionStatus | undefined): boolean {
	return status === "running" || status === "waiting_for_user";
}

export function createTerminalWatch(deps: TerminalDeps): TerminalWatch {
	const { services } = deps;
	/** Only a bridge that installed the ask hook (the server gave `hookAsks`) has asks here to answer. */
	const takesAsks = services.terminal.hookAsks !== undefined;
	const sessions = new TerminalSessions(services.clock, services.cliEnv.HOME, (sessionId) => {
		void processes.holder(sessionId).then((holder) => {
			if (!underWay(holder?.status)) sessions.terminalIdle(sessionId);
		});
	});
	const presence = new Presence();
	const register = join(services.sdk.configRoot(), "sessions");
	const processes = new CliProcesses(register, services.clock, deps.hosted, (sessionId, transition) => {
		const exited = transition === "exited";
		const event = presence.update(sessionId, !exited && underWay(processes.row(sessionId)?.status), exited);
		if (event === "idle") sessions.terminalIdle(sessionId);
		if (event !== undefined) presence.notify(sessionId, event);
		deps.announce(sessionId);
	});
	return {
		writing: async (sessionId) => {
			if (sessions.isAsked(sessionId)) return true;
			const holder = await processes.holder(sessionId);
			return holder !== undefined && holder.status !== "idle";
		},
		hasIdleTerminal: async (sessionId) =>
			!sessions.isAsked(sessionId) && (await processes.holder(sessionId))?.status === "idle",
		holds: async (sessionId) => sessions.isAsked(sessionId) || (await processes.holder(sessionId)) !== undefined,
		row: (sessionId) => {
			const row = processes.row(sessionId);
			const runStartedAt = sessions.runStartedAt(sessionId);
			return row === undefined || runStartedAt === undefined ? row : { ...row, runStartedAt };
		},
		openWatchOnly: async (ref, stored, sink) => {
			const active = underWay((await processes.holder(ref.sessionId))?.status);
			const session = await sessions.acquire(ref.sessionId, stored.path, sink, active).catch(() => undefined);
			if (session === undefined) return rejected("backend_error", "the terminal session could not be followed");
			const open = watchOnlySession(ref, session, takesAsks, () => sessions.release(ref.sessionId, sink));
			return { status: "accepted", snapshot: session.live.snapshot(), session: open };
		},
		watchPresence: (sessionId, listener) => presence.watch(sessionId, listener),
		locate: (group) => processes.locate(group),
		finishExited: (sessionId) => sessions.finishExited(sessionId),
		start: async () => {
			services.terminal.hookAsks?.(createHookAsks({ sessions, holder: (sessionId) => processes.holder(sessionId) }));
			processes.start();
		},
		dispose: async () => {
			processes.dispose();
			sessions.dispose();
			presence.clear();
		},
	};
}

/** Which sessions have a turn under way in another process, and who is told when one starts or ends. */
class Presence {
	private readonly active = new Set<SessionId>();
	private readonly listeners = new Map<SessionId, Set<(event: TerminalPresenceEvent) => void>>();

	/** The event a process's new status makes, if any: an exit is the end of whatever ran. */
	update(sessionId: SessionId, active: boolean, exited: boolean): TerminalPresenceEvent | undefined {
		const was = this.active.has(sessionId);
		if (active && !was) {
			this.active.add(sessionId);
			return "active";
		}
		if (!active && was) {
			this.active.delete(sessionId);
			return "idle";
		}
		return exited ? "idle" : undefined;
	}

	notify(sessionId: SessionId, event: TerminalPresenceEvent): void {
		for (const listener of [...(this.listeners.get(sessionId) ?? [])]) listener(event);
	}

	watch(sessionId: SessionId, listener: (event: TerminalPresenceEvent) => void): () => void {
		const set = this.listeners.get(sessionId) ?? new Set();
		set.add(listener);
		this.listeners.set(sessionId, set);
		return () => {
			set.delete(listener);
			if (set.size === 0 && this.listeners.get(sessionId) === set) this.listeners.delete(sessionId);
		};
	}

	clear(): void {
		this.active.clear();
		this.listeners.clear();
	}
}

/** The `OpenSession` of a followed terminal session: no control, and `answer` only where the hook raises asks. */
function watchOnlySession(
	ref: SessionRef,
	session: WatchedSession,
	takesAsks: boolean,
	release: () => void,
): OpenSession {
	let closed = false;
	return {
		session: ref,
		snapshot: () => session.live.snapshot(),
		...(takesAsks && {
			answer: async (answer: InteractionAnswer) => (closed ? CLOSED : session.desk.answer(answer)),
		}),
		close: async () => {
			if (closed) return;
			closed = true;
			release();
		},
	};
}
