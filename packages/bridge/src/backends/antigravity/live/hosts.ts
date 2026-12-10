/** Sessions hosted on one `agy acp --process-per-session` front, with presence locks, eviction, and lost-chat recovery. */

import type { Clock } from "../../../adapter-kit/clock";
import type { FileLock, LockFile } from "../../../adapter-kit/ports";
import { isRejected, rejected } from "../../../adapter-kit/rejections";
import {
	type CatalogSink,
	HANDOFF_RELEASE_MS,
	type NewSessionOptions,
	type OpenResult,
	type Rejected,
	type SessionSink,
	type SessionSummary,
	type TranscriptItem,
} from "../../../contract";
import { RESOURCE_NOT_FOUND } from "../acp/frames";
import type { RpcFailure } from "../acp/rpc";
import type { AgyLauncher, AgyProcess } from "../agy-process";
import type { AgyCatalogs } from "../catalog/catalogs";
import { type AgyInstall, presenceDirOf } from "../install";
import { unstoredRow } from "../store/list";
import type { MadeSessions } from "../store/made";
import type { AgySessions, HostedRows } from "../store/sessions";
import type { AgyTranscripts, HostedHistories } from "../store/transcript";
import { capacityRefusal, evictionCandidate } from "./cap";
import { AgyFront } from "./front";
import { deleteConversation, dropSession, type FrontOpener, loadOnFront, newOnFront } from "./front-open";
import { AgyHost, type HostFacts } from "./host";
import { refuseAsks } from "./load";
import { isLockableId, POLL_MS, PresenceLocks, type Taken } from "./lock";
import type { PhonePrompts } from "./phone-prompts";
import {
	type AgyMcpLease,
	type AgyMcpServers,
	chosenSettings,
	type LocatedSession,
	locateSession,
	refusalOf,
} from "./session-params";
import { UnviewedHosts } from "./unviewed";
import { AgyView, type Reopened } from "./view";
import { openWatched, WATCHING_NOTICE, type WatchDeps } from "./watch";

export interface HostsDeps {
	readonly install: AgyInstall;
	readonly launch: AgyLauncher;
	readonly client: { readonly name: string; readonly version: string };
	readonly fileLock: FileLock;
	readonly maxSessions: number;
	readonly prompts: PhonePrompts;
	readonly made: MadeSessions;
	readonly sessions: AgySessions;
	readonly transcripts: AgyTranscripts;
	readonly catalogs: AgyCatalogs;
	readonly catalog: CatalogSink;
	readonly clock: Clock;
	readonly log: (message: string) => void;
	readonly stamp?: () => Promise<string>;
	readonly mcpServer?: AgyMcpServers;
	/** Deletes the conversation agy made on disk for a session nobody prompted. */
	readonly cleanup?: (sessionId: string) => unknown;
}

type TakenLock = Extract<Taken, { readonly kind: "taken" }>;
type Loaded = AgyHost | Rejected | "held";
type Hosted = Reopened | Rejected | "held";

export class AgyHosts implements HostedRows, HostedHistories {
	private readonly hosts = new Map<string, AgyHost>();
	private readonly closing = new Map<string, Promise<void>>();
	private readonly loading = new Map<string, Promise<unknown>>();
	private readonly unviewed: UnviewedHosts;
	private readonly locks: PresenceLocks;
	private readonly front: AgyFront;
	private readonly opener: FrontOpener;
	private readonly shutdown = new AbortController();
	private readonly now: () => number;
	private opening = 0;

	constructor(private readonly deps: HostsDeps) {
		this.now = () => deps.clock.now();
		this.unviewed = new UnviewedHosts(deps.clock, (host) => void this.closeHost(host));
		this.locks = new PresenceLocks(presenceDirOf(deps.install), deps.fileLock);
		this.front = new AgyFront(deps.launch, {
			client: deps.client,
			log: deps.log,
			signal: this.shutdown.signal,
			...(deps.stamp !== undefined && { stamp: deps.stamp }),
			exited: (process, reason) => {
				for (const host of [...this.hosts.values()]) {
					if (host.process === process) host.lose(reason);
				}
			},
		});
		this.opener = {
			front: this.front,
			idle: () => this.hosts.size === 0,
			install: deps.install,
			catalogs: deps.catalogs,
			...(deps.cleanup !== undefined && { cleanup: deps.cleanup }),
		};
	}

	async openNew(options: NewSessionOptions, sink: SessionSink): Promise<OpenResult> {
		const made = await this.withRoom(() => this.created(options));
		return isRejected(made) ? made : this.viewOf({ host: made }, sink);
	}

	async openExisting(sessionId: string, sink: SessionSink): Promise<OpenResult> {
		if (!isLockableId(sessionId)) return rejected("not_found", `no Antigravity session ${sessionId}`);
		if (!this.locks.heldElsewhere(sessionId)) {
			const hosted = await this.hosted(sessionId);
			if (hosted !== "held") return isRejected(hosted) ? hosted : this.viewOf(hosted, sink);
		}
		const found = await this.located(sessionId);
		return isRejected(found) ? found : openWatched(this.watchDeps(sessionId), found, sink);
	}

	row(sessionId: string): SessionSummary | undefined {
		const host = this.hosts.get(sessionId);
		return host === undefined || host.ended ? undefined : host.summary();
	}

	host(sessionId: string): AgyHost | undefined {
		const host = this.hosts.get(sessionId);
		return host?.ended === false ? host : undefined;
	}

	heldElsewhere(sessionId: string): boolean {
		return this.locks.heldElsewhere(sessionId);
	}

	async closeSession(sessionId: string): Promise<void> {
		const host = this.host(sessionId);
		if (host !== undefined) await this.closeHost(host);
		await this.closing.get(sessionId);
	}

	/**
	 * Closes the session's host now, without the unviewed grace, so a terminal `agy` can go on with it: `session/close`
	 * ends its worker, then its presence lock goes. `busy` while it has work, while the close outlives
	 * `HANDOFF_RELEASE_MS` (it goes on, the lock held until it ends), or while another process holds the lock.
	 */
	async letGo(sessionId: string): Promise<Rejected | undefined> {
		const until = this.now() + HANDOFF_RELEASE_MS;
		await this.loading.get(sessionId);
		const host = this.host(sessionId);
		if (host !== undefined && !host.idle()) return rejected("busy", "the session has work under way");
		if (!(await this.closedBy(sessionId, until))) return rejected("busy", "Antigravity is still closing the session");
		return this.locks.heldElsewhere(sessionId) ? rejected("busy", "a terminal runs this session already") : undefined;
	}

	private closedBy(sessionId: string, until: number): Promise<boolean> {
		return new Promise((resolve) => {
			const cancel = this.deps.clock.after(until - this.now(), () => resolve(false));
			const settle = (closed: boolean) => {
				cancel();
				resolve(closed);
			};
			this.closeSession(sessionId).then(
				() => settle(true),
				() => settle(false),
			);
		});
	}

	async history(sessionId: string): Promise<readonly TranscriptItem[] | undefined> {
		await this.closing.get(sessionId);
		await this.loading.get(sessionId);
		return this.host(sessionId)?.transcript();
	}

	async dispose(): Promise<void> {
		this.shutdown.abort();
		const hosts = [...this.hosts.values()];
		for (const host of hosts) host.shutDown();
		await this.front.stopped();
		await Promise.all(this.closing.values());
		for (const host of hosts) host.releaseLock();
	}

	private async created(options: NewSessionOptions, replaces?: string): Promise<AgyHost | Rejected> {
		const mcpLease = this.deps.mcpServer?.(crypto.randomUUID());
		const opened = await newOnFront(this.opener, options.cwd, mcpLease);
		if (isRejected(opened)) {
			mcpLease?.release();
			return opened;
		}
		const { front, created } = opened;
		const { sessionId } = created;
		const taken = isLockableId(sessionId) ? this.locks.take(sessionId) : undefined;
		if (taken?.kind !== "taken") {
			mcpLease?.release();
			await dropSession(this.opener, front, sessionId);
			return rejected(
				"backend_error",
				taken?.kind === "failed" ? taken.message : `agy named the session ${sessionId}, which it cannot lock`,
			);
		}
		mcpLease?.rebind(sessionId);
		const at = this.now();
		const handedBack = replaces === undefined ? undefined : this.deps.made.get(replaces)?.firstPrompt;
		const listed = unstoredRow(sessionId, {
			at,
			options,
			...(handedBack !== undefined && { firstPrompt: handedBack }),
		});
		const facts = {
			listed,
			origin: "broski" as const,
			cwd: options.cwd,
			options: created.configOptions ?? [],
			history: [],
		};
		const host = this.hostOf(front, taken.lock, facts, mcpLease);
		const chosen = await chosenSettings(host, options);
		if (chosen !== undefined) {
			await host.close();
			deleteConversation(this.opener, sessionId);
			return chosen;
		}
		this.deps.made.note(sessionId, options, at, replaces);
		return host;
	}

	private hosted(sessionId: string): Promise<Hosted> {
		const hosting = this.hostedNow(sessionId).finally(() => {
			if (this.loading.get(sessionId) === hosting) this.loading.delete(sessionId);
		});
		this.loading.set(sessionId, hosting);
		return hosting;
	}

	private async hostedNow(sessionId: string): Promise<Hosted> {
		const host = await this.loaded(sessionId);
		if (host instanceof AgyHost) return { host };
		if (host === "held" || host.rejection.code !== "not_found") return host;
		return (await this.replaced(sessionId)) ?? host;
	}

	private async replaced(lost: string): Promise<Reopened | Rejected | undefined> {
		const made = this.deps.made.get(lost);
		if (made === undefined || made.stored || made.forked) return undefined;
		const host = await this.withRoom(() => this.created(made.options, lost));
		if (isRejected(host)) return host;
		return { host, returned: made.firstPrompt === undefined ? [] : [made.firstPrompt] };
	}

	private async loaded(sessionId: string): Promise<Loaded> {
		await this.closing.get(sessionId);
		const hosted = this.host(sessionId);
		if (hosted !== undefined) return hosted;
		const found = await this.located(sessionId);
		if (isRejected(found)) return found;
		if (found.listed.unstored !== undefined) return rejected("not_found", `no Antigravity session ${sessionId}`);
		return this.withRoom<AgyHost | "held">(() => this.load(found));
	}

	private async load(facts: LocatedSession): Promise<Loaded> {
		const { sessionId } = facts.listed;
		const taken = this.locks.take(sessionId);
		if (taken.kind !== "taken") return taken.kind === "held" ? "held" : rejected("backend_error", taken.message);
		const mcpLease = this.deps.mcpServer?.(sessionId);
		const cwd = facts.cwd ?? this.deps.install.voidDir;
		const unhosted = () => this.host(sessionId) === undefined && !this.loading.has(sessionId);
		const opened = await loadOnFront(this.opener, sessionId, cwd, mcpLease, unhosted);
		if (isRejected(opened)) {
			mcpLease?.release();
			taken.lock.release();
			return opened;
		}
		const { front, loaded } = opened;
		if (!loaded.loaded.ok) {
			mcpLease?.release();
			refuseAsks(loaded.asked);
			return this.loadRefused(sessionId, loaded.loaded.failure, taken);
		}
		const at = facts.listed.updatedAt;
		const replayed = this.deps.transcripts.filled(sessionId, loaded.history.items(sessionId, at), at);
		const stored = this.deps.prompts.restored(sessionId, replayed);
		const options = loaded.loaded.result.configOptions ?? [];
		const host = this.hostOf(front, taken.lock, { ...facts, options, history: stored }, mcpLease);
		for (const update of loaded.facts) host.replayed(update);
		host.asked(loaded.asked);
		return host;
	}

	private loadRefused(sessionId: string, failure: RpcFailure, taken: TakenLock): Rejected {
		if (failure.code === RESOURCE_NOT_FOUND || /not found/i.test(failure.message)) {
			taken.discard();
			return rejected("not_found", `no Antigravity session ${sessionId}`);
		}
		taken.lock.release();
		return refusalOf("could not load the session", failure);
	}

	private async withRoom<T extends AgyHost | "held">(open: () => Promise<T | Rejected>): Promise<T | Rejected> {
		const room = this.makeRoom();
		if (isRejected(room)) return room;
		this.opening += 1;
		try {
			await room.done;
			if (this.shutdown.signal.aborted) return rejected("closed", "the Antigravity backend has shut down");
			const opened = await open();
			if (!(opened instanceof AgyHost)) return opened;
			if (this.shutdown.signal.aborted) {
				opened.shutDown();
				opened.releaseLock();
				return rejected("closed", "the Antigravity backend has shut down");
			}
			this.hosts.set(opened.sessionId, opened);
			this.unviewed.review(opened);
			return opened;
		} finally {
			this.opening -= 1;
		}
	}

	private makeRoom(): { readonly done: Promise<unknown> } | Rejected {
		const closing: Promise<void>[] = [];
		while (this.hosts.size + this.opening >= this.deps.maxSessions) {
			const victim = evictionCandidate(this.hosts.values());
			if (victim === undefined) return capacityRefusal(this.deps.maxSessions);
			closing.push(this.closeHost(victim));
		}
		return { done: Promise.all(closing) };
	}

	private closeHost(host: AgyHost): Promise<void> {
		this.forget(host);
		const done = host
			.close()
			.then(() => this.deps.transcripts.handOver(host.sessionId, host.transcript()))
			.finally(() => {
				if (this.closing.get(host.sessionId) === done) this.closing.delete(host.sessionId);
			});
		this.closing.set(host.sessionId, done);
		return done;
	}

	private hostOf(agy: AgyProcess, lock: LockFile, facts: HostFacts, mcpLease?: AgyMcpLease): AgyHost {
		return new AgyHost(
			{
				agy,
				lock,
				clock: this.deps.clock,
				...(mcpLease !== undefined && { mcpLease }),
				prompts: this.deps.prompts,
				catalog: this.deps.catalog,
				catalogChanged: () => this.deps.catalogs.invalidate(),
				commandsAnnounced: (cwd, commands) => void this.deps.catalogs.announced(cwd, commands),
				now: this.now,
				log: this.deps.log,
				ran: () => this.deps.sessions.invalidate(),
				prompted: (host, text) => {
					this.deps.made.prompted(host.sessionId, text, host.settings());
					const made = this.deps.made.get(host.sessionId);
					return made === undefined || made.stored === true
						? undefined
						: unstoredRow(host.sessionId, made, this.deps.install.voidDir);
				},
				viewChanged: (host) => this.unviewed.review(host),
				ended: (host) => this.forget(host),
			},
			facts,
		);
	}

	private viewOf({ host, returned }: Reopened, sink: SessionSink): OpenResult {
		const view = new AgyView({ reopen: (sessionId) => this.reopened(sessionId), now: this.now }, host, sink);
		if (returned !== undefined) view.replacedOnOpen(returned);
		return { status: "accepted", session: view, snapshot: view.snapshot() };
	}

	private async reopened(sessionId: string): Promise<Reopened | Rejected> {
		const hosted = await this.hosted(sessionId);
		return hosted === "held" ? rejected("busy", WATCHING_NOTICE) : hosted;
	}

	private forget(host: AgyHost): void {
		this.unviewed.forget(host);
		if (this.hosts.get(host.sessionId) === host) this.hosts.delete(host.sessionId);
		this.deps.transcripts.forget(host.sessionId);
	}

	private located(sessionId: string): Promise<LocatedSession | Rejected> {
		return locateSession(this.deps.sessions, this.deps.made, this.deps.install.voidDir, sessionId);
	}

	private watchDeps(sessionId: string): WatchDeps {
		return {
			ref: { backend: "antigravity", sessionId },
			terminalHolds: () => this.locks.heldElsewhere(sessionId),
			locate: () => this.located(sessionId),
			openHosted: async (sink) => {
				const hosted = await this.reopened(sessionId);
				return isRejected(hosted) ? hosted : this.viewOf(hosted, sink);
			},
			pollMs: POLL_MS,
			now: this.now,
		};
	}
}
