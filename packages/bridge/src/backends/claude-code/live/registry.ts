/**
 * The `LiveSessions` `backend.ts` builds: one host per hosted session (D1), opened, reached and ended here. Every
 * hosted CLI runs under a holder that outlives the bridge (D32): at start the registry takes over every holder an
 * earlier bridge left (`adopting`), and a shutdown with work under way lets go of the holder instead of ending it.
 */

import { adoptLeftHolders, holderDirs } from "../../../adapter-kit/holder/holders";
import { REPLAY_TRUNCATED_NOTICE } from "../../../adapter-kit/holder/protocol";
import { exitedWithin } from "../../../adapter-kit/process-identity";
import { CLOSED, isRejected, rejected } from "../../../adapter-kit/rejections";
import {
	emptySnapshot,
	HANDOFF_RELEASE_MS,
	type NewSessionOptions,
	type OpenResult,
	type OpenSession,
	type OpenTarget,
	type Rejected,
	type SessionId,
	type SessionRef,
	type SessionSink,
} from "../../../contract";
import { clip } from "../bounds";
import { readMeta } from "../holder/holders";
import type { HolderMeta } from "../holder/records";
import { type ChildPart, isUuid, parseChildRef } from "../ids";
import { noticeEvent } from "../mapping/notices";
import type { LiveDeps } from "../ports/deps";
import type { LiveSessions } from "../ports/live";
import type { LiveOverlay, LiveRow } from "../ports/store";
import { errorText } from "./error-text";
import { attachHeld, type WhileStopping } from "./holder-starts";
import { SessionHost } from "./host";
import type { HostHooks, HostStart } from "./host-types";
import { KeyedLock } from "./keyed-lock";
import { newSessionState } from "./new-session";
import { openView } from "./open-view";
import { isDirectory, storedStart } from "./stored-start";

function notASession(sessionId: string): Rejected {
	return rejected("not_found", `no Claude Code session ${clip(sessionId, 64)}`);
}

class Registry implements LiveSessions, LiveOverlay {
	private readonly hosts = new Map<SessionId, SessionHost>();
	private readonly locks = new KeyedLock();
	/** Hosts that ended but whose process may still run, by session id: its register entry is still this bridge's (D28). */
	private readonly ending = new Map<SessionId, SessionHost>();
	/** The holders an earlier bridge left, by the session their CLI holds, until each is taken over or let be. */
	private readonly left = new Map<SessionId, HolderMeta>();
	/** Taking them over: every open waits for it, so no second CLI ever starts on a session a holder runs. */
	private readonly adopting: Promise<void>;
	private disposing: Promise<void> | undefined;

	private readonly hooks: HostHooks = {
		idle: (host) => {
			void this.locks.run(host.sessionId, async () => {
				if (!host.ended && !host.attached && host.idle()) await host.finish();
			});
		},
		forget: (host) => {
			if (this.hosts.get(host.sessionId) !== host) return;
			this.hosts.delete(host.sessionId);
			this.ending.set(host.sessionId, host);
		},
		released: (host) => {
			if (this.ending.get(host.sessionId) === host) this.ending.delete(host.sessionId);
		},
		renamed: (host, previous) => {
			if (this.hosts.get(previous) === host) this.hosts.delete(previous);
			this.hosts.set(host.sessionId, host);
		},
		lost: (host, replaced) => {
			void this.locks.run(host.sessionId, async () => {
				host.release();
				if (!replaced) await this.adoptHolder(host.sessionId, "refuse");
			});
		},
	};

	constructor(private readonly deps: LiveDeps) {
		const { root } = deps.services.holders;
		for (const meta of holderDirs(root).map(readMeta)) if (meta !== undefined) this.left.set(meta.sessionId, meta);
		this.adopting = adoptLeftHolders(root, readMeta, (meta) => this.adoptLeft(meta));
	}

	row(sessionId: SessionId): LiveRow | undefined {
		const child = parseChildRef(sessionId);
		if (child) return this.hosts.get(child.parentId)?.childRow(child.agentId);
		return this.hosts.get(sessionId)?.row();
	}

	isHosted(sessionId: SessionId): boolean {
		const host = this.hosts.get(sessionId);
		return (host !== undefined && !host.ended) || this.ending.has(sessionId) || this.left.has(sessionId);
	}

	isHostedProcess(pid: number): boolean {
		for (const host of [...this.hosts.values(), ...this.ending.values()]) if (host.cliPid === pid) return true;
		for (const meta of this.left.values()) if (meta.cliPid === pid) return true;
		return false;
	}

	busy(sessionId: SessionId): boolean {
		const host = this.hosts.get(sessionId);
		return host !== undefined && !host.ended && !host.idle();
	}

	cwdOf(sessionId: SessionId): string | undefined {
		const host = this.hosts.get(sessionId);
		return host !== undefined && !host.ended ? host.cwd : undefined;
	}

	summary(sessionId: SessionId) {
		const host = this.hosts.get(sessionId);
		return host !== undefined && !host.ended ? host.summary() : undefined;
	}

	async open(target: OpenTarget, sink: SessionSink): Promise<OpenResult> {
		await this.adopting;
		if (target.kind === "new") return this.openNew(target.options, sink);
		const { sessionId } = target.session;
		if (!isUuid(sessionId)) return notASession(sessionId);
		return this.locks.run(sessionId, () => this.openExisting(sessionId, sink));
	}

	async openChild(ref: SessionRef, child: ChildPart, sink: SessionSink): Promise<OpenResult> {
		const host = this.hosts.get(child.parentId);
		if (host && !host.ended) return host.openChild(child.agentId, sink);
		const found = await this.deps.store.get(ref.sessionId, this);
		if (found.status === "rejected") return found;
		const session: OpenSession = {
			session: ref,
			snapshot: emptySnapshot,
			close: async () => undefined,
		};
		return { status: "accepted", session, snapshot: emptySnapshot() };
	}

	end(sessionId: SessionId): Promise<void> {
		return this.locks.run(sessionId, async () => {
			await this.hosts.get(sessionId)?.finish();
		});
	}

	async handoff(sessionId: SessionId): Promise<Rejected | undefined> {
		const until = Date.now() + HANDOFF_RELEASE_MS;
		await this.adopting;
		return this.locks.run(sessionId, async () => {
			const host = this.hosts.get(sessionId);
			const live = host !== undefined && !host.ended ? host : undefined;
			if (live && !live.idle()) return rejected("busy", "the session has work under way");
			const pids = [live?.cliPid, this.ending.get(sessionId)?.cliPid].filter((pid) => pid !== undefined);
			const exited = Promise.all(pids.map((pid) => exitedWithin(pid, until - Date.now())));
			await live?.finish(true);
			if ((await exited).every(Boolean)) return undefined;
			return rejected("busy", "the session's Claude Code is still shutting down");
		});
	}

	dispose(): Promise<void> {
		this.disposing ??= this.endAll();
		return this.disposing;
	}

	/** Every host ends at once; one with work under way is let go instead, its holder keeping it for the next bridge. */
	private async endAll(): Promise<void> {
		await Promise.all([...this.hosts.values()].map((host) => (host.worthKeeping ? host.release() : host.finish())));
		await this.adopting;
	}

	private async openNew(options: NewSessionOptions, sink: SessionSink): Promise<OpenResult> {
		if (this.disposing) return CLOSED;
		if (!isDirectory(options.cwd)) return rejected("not_found", `${options.cwd} is not a directory`);
		const state = await newSessionState(this.deps.catalogue, options);
		if (isRejected(state)) return state;
		const sessionId = crypto.randomUUID();
		const start = {
			sessionId,
			cwd: options.cwd,
			resume: false,
			snapshot: state.snapshot,
			tail: null,
			model: state.model,
		};
		return this.locks.run(sessionId, () => this.hostAndAttach(start, sink));
	}

	/** Under the lock: the host this bridge has, else the CLI a holder runs taken over, else a host resuming the file. */
	private async openExisting(sessionId: SessionId, sink: SessionSink): Promise<OpenResult> {
		const held = await this.adoptHolder(sessionId, "wait");
		if (held !== undefined) return isRejected(held) ? held : this.attach(held, sink);
		const start = await storedStart(this.deps, this, sessionId);
		return isRejected(start) ? start : this.hostAndAttach(start, sink);
	}

	/**
	 * A holder an earlier bridge left: taken over, or, when it is gone mid-turn, the turn re-run by a new CLI once the old
	 * one no longer runs (D32).
	 */
	private async adoptLeft(meta: HolderMeta): Promise<void> {
		try {
			await this.locks.run(meta.sessionId, async () => {
				const held = await this.adoptHolder(meta.sessionId, "refuse");
				if (held === undefined && meta.running) await this.resumeInterrupted(meta.sessionId);
			});
		} finally {
			this.left.delete(meta.sessionId);
		}
	}

	/** Under the session lock: a host whose CLI re-runs the turn left interrupted on disk, shown as a run of its own. */
	private async resumeInterrupted(sessionId: SessionId): Promise<void> {
		const start = await storedStart(this.deps, this, sessionId);
		if (isRejected(start) || this.disposing) return;
		const host = new SessionHost(this.deps, this, { ...start, interruptedTurn: true }, this.hooks);
		this.hosts.set(host.sessionId, host);
		if ((await host.begin()) || this.disposing) await host.finish();
	}

	/**
	 * Under the session lock: the host this bridge has, else the session's holder taken over, else undefined. A takeover
	 * that fails lets the holder go: it never stops the CLI, whose run goes on, and the next open tries again.
	 */
	private async adoptHolder(
		sessionId: SessionId,
		whileStopping: WhileStopping,
	): Promise<SessionHost | Rejected | undefined> {
		if (this.disposing) return CLOSED;
		const existing = this.hosts.get(sessionId);
		if (existing && !existing.ended) return existing;
		const held = await attachHeld(this.deps.services.holders, sessionId, whileStopping);
		if (held === undefined || isRejected(held)) return held;
		const start = this.disposing ? CLOSED : await storedStart(this.deps, this, sessionId, held);
		if (isRejected(start)) {
			held.link.detach();
			return start;
		}
		const host = new SessionHost(this.deps, this, start, this.hooks);
		this.hosts.set(host.sessionId, host);
		const failure = await host.begin();
		if (failure || this.disposing) {
			host.release();
			return failure ?? CLOSED;
		}
		if (held.hello.truncated) host.live.emit(noticeEvent("warning", REPLAY_TRUNCATED_NOTICE));
		return host;
	}

	private async hostAndAttach(start: HostStart, sink: SessionSink): Promise<OpenResult> {
		if (this.disposing) return CLOSED;
		const host = new SessionHost(this.deps, this, start, this.hooks);
		this.hosts.set(host.sessionId, host);
		const failure = (await host.begin()) ?? (start.resume ? undefined : await this.claim(start.sessionId));
		if (failure || this.disposing) {
			await host.finish();
			return failure ?? CLOSED;
		}
		return this.attach(host, sink);
	}

	/** A new session is the bridge's once its CLI took it: a start that failed made nothing to own. */
	private async claim(sessionId: SessionId): Promise<Rejected | undefined> {
		try {
			await this.deps.ownership.claim(sessionId);
			return undefined;
		} catch (error) {
			return rejected("backend_error", `the session could not be recorded: ${errorText(error)}`);
		}
	}

	private attach(host: SessionHost, sink: SessionSink): OpenResult {
		const snapshot = host.attach(sink);
		return { status: "accepted", session: openView(host, sink), snapshot };
	}
}

export function createLiveSessions(deps: LiveDeps): LiveSessions {
	return new Registry(deps);
}
