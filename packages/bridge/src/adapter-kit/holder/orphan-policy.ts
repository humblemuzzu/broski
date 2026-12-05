/**
 * How long a holder keeps its agent process with no bridge attached. Work under way goes on, since a bridge restart is
 * what this is for; an ask waits the longest, for a human who may answer from a phone tomorrow. Past its limit the
 * holder stops the agent, which has saved whatever the session did in its file anyway.
 */

/** What the holder's replay says of the session now. */
export interface HeldState {
	/** A run, compaction or retry is under way. */
	readonly running: boolean;
	/** An ask waits for a human. */
	readonly asking: boolean;
}

export interface OrphanLimits {
	readonly idleMs: number;
	readonly runningMs: number;
	readonly askingMs: number;
}

export const ORPHAN_LIMITS: OrphanLimits = {
	idleMs: 10 * 60_000,
	runningMs: 4 * 60 * 60_000,
	askingMs: 24 * 60 * 60_000,
};

/** When an unattached holder stops its agent; an idle session counts from when it went idle, if that is later. */
export function orphanDeadline(
	state: HeldState,
	at: { readonly orphanedAt: number; readonly idleSince: number },
	limits: OrphanLimits,
): number {
	if (state.asking) return at.orphanedAt + limits.askingMs;
	if (state.running) return at.orphanedAt + limits.runningMs;
	return Math.max(at.orphanedAt, at.idleSince) + limits.idleMs;
}
