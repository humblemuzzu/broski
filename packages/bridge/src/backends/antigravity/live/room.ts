/**
 * The set of hosted Antigravity sessions: bounds how many workers run at once (`cap.ts`), closes unviewed sessions
 * after their grace (`unviewed.ts`), and tracks closes in flight so transcript reads and handoff wait for them.
 */

import type { Clock } from "../../../adapter-kit/clock";
import { isRejected, rejected } from "../../../adapter-kit/rejections";
import type { Rejected } from "../../../contract";
import type { AgyTranscripts } from "../store/transcript";
import { capacityRefusal, evictionCandidate } from "./cap";
import { AgyHost } from "./host";
import { UnviewedHosts } from "./unviewed";

export interface RoomDeps {
	readonly maxSessions: number;
	readonly clock: Clock;
	readonly shutdown: AbortSignal;
	readonly transcripts: AgyTranscripts;
}

export class HostRoom {
	private readonly hosts = new Map<string, AgyHost>();
	private readonly closing = new Map<string, Promise<void>>();
	private readonly unviewed: UnviewedHosts;
	private opening = 0;

	constructor(private readonly deps: RoomDeps) {
		this.unviewed = new UnviewedHosts(deps.clock, (host) => void this.closeHost(host));
	}

	get empty(): boolean {
		return this.hosts.size === 0;
	}

	get(sessionId: string): AgyHost | undefined {
		const host = this.hosts.get(sessionId);
		return host?.ended === false ? host : undefined;
	}

	all(): AgyHost[] {
		return [...this.hosts.values()];
	}

	review(host: AgyHost): void {
		this.unviewed.review(host);
	}

	forget(host: AgyHost): void {
		this.unviewed.forget(host);
		if (this.hosts.get(host.sessionId) === host) this.hosts.delete(host.sessionId);
		this.deps.transcripts.forget(host.sessionId);
	}

	awaitClosing(sessionId: string): Promise<void> | undefined {
		return this.closing.get(sessionId);
	}

	async waitClosing(): Promise<void> {
		await Promise.all(this.closing.values());
	}

	async closeSession(sessionId: string): Promise<void> {
		const host = this.get(sessionId);
		if (host !== undefined) await this.closeHost(host);
		await this.closing.get(sessionId);
	}

	closedBy(sessionId: string, until: number): Promise<boolean> {
		return new Promise((resolve) => {
			const cancel = this.deps.clock.after(until - this.deps.clock.now(), () => resolve(false));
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

	async withRoom<T extends AgyHost | "held">(open: () => Promise<T | Rejected>): Promise<T | Rejected> {
		const room = this.makeRoom();
		if (isRejected(room)) return room;
		this.opening += 1;
		try {
			await room.done;
			if (this.deps.shutdown.aborted) return rejected("closed", "the Antigravity backend has shut down");
			const opened = await open();
			if (!(opened instanceof AgyHost)) return opened;
			if (this.deps.shutdown.aborted) {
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
}
