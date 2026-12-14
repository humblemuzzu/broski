/**
 * Where a terminal's session stands for the phone: the entry the next run starts after, which that run's transcript is
 * cut at, and where `/tree` moved the leaf, which Pi does not write (pi-coding-agent 1.10.0
 * `dist/core/session-manager.js:1202-1215`): the transcript ends there while the file's last entry is unchanged.
 */

import type { LiveState } from "../../../adapter-kit/live-state";
import type { MovedLeaf } from "../ports";
import type { TerminalState } from "./protocol";

export class TerminalLeaf {
	private current: string | null = null;
	/** Where the terminal says its leaf is; an extension older than v11 says nothing. */
	private moved: MovedLeaf | undefined;

	/** `running`: a run's own cut ends the transcript while it is on, so a move then changes nothing a view reads. */
	constructor(
		private readonly live: LiveState,
		private readonly running: () => boolean,
	) {}

	/** The entry the next run starts after. */
	get id(): string | null {
		return this.current;
	}

	/** Where the leaf was moved, which the session's row carries to the store. */
	get shown(): MovedLeaf | undefined {
		return this.moved;
	}

	reconcile(state: TerminalState): void {
		this.current = state.leafId;
		if (state.lastEntryId !== undefined) this.move({ leafEntryId: state.leafId, lastEntryId: state.lastEntryId });
	}

	runStarts(leafId: string | null): void {
		this.current = leafId;
	}

	treeMoved(leafId: string | null, lastEntryId: string | null): void {
		this.current = leafId;
		this.move({ leafEntryId: leafId, lastEntryId });
	}

	/** The transcript the views read ends somewhere else: they read it again. */
	private move(moved: MovedLeaf): void {
		const before = this.moved;
		this.moved = moved;
		const same = before?.leafEntryId === moved.leafEntryId && before.lastEntryId === moved.lastEntryId;
		if (before === undefined || same || this.running()) return;
		this.live.emit({ type: "resynced", snapshot: this.live.snapshot() });
	}
}
