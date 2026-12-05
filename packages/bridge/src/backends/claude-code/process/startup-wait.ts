/**
 * Waiting on a CLI's `initialize` answer, for a probe (D7) and a host's start (D1): no control request has a timeout of
 * its own, and a CLI waiting on the network at startup would hold the wait forever.
 */

import type { Query, SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import type { Clock } from "../ports/time";

export const INITIALIZE_TIMEOUT_MS = 20_000;

export interface Deadline {
	/** Resolves with why the wait is over: the time ran out, or the signal aborted. */
	readonly reached: Promise<Error>;
	cancel(): void;
}

export function initializeDeadline(clock: Clock, signal?: AbortSignal): Deadline {
	let cancelTimer = () => {};
	let aborted = () => {};
	const reached = new Promise<Error>((resolve) => {
		cancelTimer = clock.after(INITIALIZE_TIMEOUT_MS, () => resolve(new Error("Claude Code did not answer in time")));
		aborted = () => resolve(new Error("the start was cancelled"));
	});
	if (signal?.aborted) aborted();
	else signal?.addEventListener("abort", aborted, { once: true });
	return {
		reached,
		cancel: () => {
			cancelTimer();
			signal?.removeEventListener("abort", aborted);
		},
	};
}

/** The CLI's answer; throws the SDK's rejection, or the deadline's reason once it comes first. */
export async function initializedBy(query: Query, deadline: Deadline): Promise<SDKControlInitializeResponse> {
	const init = await Promise.race([query.initializationResult(), deadline.reached]);
	if (init instanceof Error) throw init;
	return init;
}
