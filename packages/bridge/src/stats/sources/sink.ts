import type { RunEvent, TurnEvent } from "../types";

/** What a reader hands the scanner for one source; every write is attributed to that source. */
export interface SourceSink {
	readonly path: string;
	turn(turn: TurnEvent): void;
	run(run: RunEvent): void;
	/** `child`'s spend belongs to session `parent`. */
	link(child: string, parent: string): void;
	/** Claude Code's per-session ledger, the latest one per session, with the session's working directory. */
	ledger(sessionId: string, models: string, cwd: string): void;
	/** The source turned out to be a copy of another harness's data: everything it produced is dropped. */
	dropSource(): void;
}
