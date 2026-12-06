/**
 * What a bridge and the holder of a hosted session's agent process say to each other over the holder's unix socket, one
 * JSON line at a time. The agent's own records travel as it wrote them; the holder's carry a `holder` key first, which
 * no agent record has (every one starts with `type`). A holder outlives the bridge that started it and runs that
 * bridge's code, so each backend versions its holders, and a bridge talks only to a holder of its own version.
 */

import { join } from "node:path";

export const SOCKET_FILE = "sock";
export const META_FILE = "holder.json";

/** The holder's greeting, which the replay follows; a backend's own fields ride beside these. */
export interface HelloFrame {
	readonly holder: "hello";
	readonly version: number;
	readonly sessionId: string;
	/** Records the replay holds, which follow before `live`. */
	readonly replayed: number;
	/** The replay lost the start of the run under way. */
	readonly truncated: boolean;
	/** Wall-clock epoch ms when the active run or compaction started, if one is under way. */
	readonly runStartedAt?: number;
	/** The frame as it came, for the fields a backend's holder adds. */
	readonly frame: Readonly<Record<string, unknown>>;
}

/** A warning for the phone when a hello says `truncated`: the run's history shows the rest once the run has ended. */
export const REPLAY_TRUNCATED_NOTICE =
	"This bridge restarted during a run too long to replay: the run goes on, and what it did before shows once it has ended.";

export interface ExitFrame {
	readonly holder: "exit";
	readonly code: number | null;
	readonly signal: string | null;
	readonly error?: string;
	readonly stderr: string;
}

/**
 * `stopping` answers a bridge that connects while the holder stops its agent, in place of `hello`; a bridge of before
 * the frame reads the closed connection as a holder that does not greet, and refuses the session as for one.
 */
export type HolderFrame =
	| Omit<HelloFrame, "frame">
	| ExitFrame
	| { readonly holder: "live" }
	| { readonly holder: "replaced" }
	| { readonly holder: "stopping" }
	| { readonly holder: "oversized"; readonly bytes: number };

/**
 * `stop` runs the holder's own shutdown ladder. `eof` and `signal` are a bridge's own ladder step by step: the agent's
 * stdin closed, then a signal to its process group.
 */
export type BridgeControl =
	| { readonly holder: "stop" }
	| { readonly holder: "eof" }
	| { readonly holder: "signal"; readonly signal: HolderSignal };

export type HolderSignal = "SIGTERM" | "SIGKILL";

export const CONTROL_PREFIX = '{"holder":';

export function controlLine(frame: HolderFrame | BridgeControl): string {
	return `${JSON.stringify(frame)}\n`;
}

export function socketOf(dir: string): string {
	return join(dir, SOCKET_FILE);
}

export function metaOf(dir: string): string {
	return join(dir, META_FILE);
}

/** The control frame `line` holds; undefined for an agent's record. */
export function controlOf(line: string): Readonly<Record<string, unknown>> | undefined {
	if (!line.startsWith(CONTROL_PREFIX)) return undefined;
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
