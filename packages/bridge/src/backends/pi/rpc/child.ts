/**
 * One `pi --mode rpc` on the adapter kit's stdio child, whose stop ladder is Pi's (pi-coding-agent 1.10.0
 * `docs/rpc.md:91-97`): Pi finishes pending work on stdin's end, and a second signal then exits at once, so SIGTERM is
 * sent once. A hosted session's ladder runs in its holder (`holder/`), a probe's in the bridge, and an idle host's stop
 * must end inside the teardown's 5 s (`lifecycle/teardown.ts`). A healthy `pi` is gone in a few hundred ms; a longer
 * wait could only save an OAuth refresh in flight, which Pi waits for since 1.5.1 (`CHANGELOG.md:415`), and a stop
 * nobody waits on lets finish (`UNASKED_STOP_AFTER_EOF_MS`). Session files are appended synchronously.
 */

import { type RecordSink, StdioChild } from "../../../adapter-kit/stdio-child";
import type { PiEnd, PiTransport } from "./transport";

export interface PiLaunch {
	readonly cliPath: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
}

/**
 * How long a holder that stops `pi` unasked, which nobody waits on, lets its shutdown run: Pi waits there for an OAuth
 * refresh in flight to be saved (pi-coding-agent 1.10.0 `dist/core/agent-session-runtime.js:329-338`,
 * `dist/extensions/mcp/runtime.js:435-445`), which Pi bounds at 15 s (pi-ai 1.10.0 `dist/auth/resolve.js:47, 78`, pi-mcp
 * 1.10.0 `dist/oauth/client-settings.js:78`); a second more is for saving it.
 */
export const UNASKED_STOP_AFTER_EOF_MS = 16_000;

export class PiProcess extends StdioChild implements PiTransport {
	readonly ended: Promise<PiEnd>;

	constructor(launch: PiLaunch, records: RecordSink) {
		const { cliPath, args, cwd, env } = launch;
		super({ executable: cliPath, args: ["--mode", "rpc", ...args], cwd, env }, records);
		this.ended = this.exited.then((exit) => ({ kind: "exit", exit, stderr: this.stderrTail() }));
	}

	detach(): void {
		void this.stop();
	}
}
