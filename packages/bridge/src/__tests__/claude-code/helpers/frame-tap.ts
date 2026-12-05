/**
 * What the real CLI wrote, as the hosts read it: a `ClaudeSdk` whose queries keep every frame they yield, and what a
 * background agent's wake-up turn looked like in them (adapter README D8).
 */

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSdk } from "../../../backends/claude-code/ports";

/** `sdk`, with every frame its queries yield pushed to `frames` in the order the hosts read them. */
export function tappedSdk(sdk: ClaudeSdk, frames: SDKMessage[]): ClaudeSdk {
	return {
		...sdk,
		query: (params) => {
			const query = sdk.query(params);
			const read = { [Symbol.asyncIterator]: query[Symbol.asyncIterator].bind(query) };
			query[Symbol.asyncIterator] = async function* () {
				for await (const frame of read) {
					frames.push(frame);
					yield frame;
				}
			};
			return query;
		},
	};
}

export interface WakeUp {
	/** The first `system` frame after the agent's `task_notification` and the list it emptied. */
	readonly opener: string | undefined;
	/** Every `session_state_changed` from the first turn's `result` on, in order. */
	readonly states: readonly string[];
}

export function wakeUpOf(frames: readonly SDKMessage[]): WakeUp {
	const after = frames.slice(frames.findIndex((frame) => frame.type === "result") + 1);
	const ended = after.findIndex((frame) => frame.type === "system" && frame.subtype === "task_notification");
	const opener = after
		.slice(ended + 1)
		.find((frame) => frame.type === "system" && frame.subtype !== "background_tasks_changed");
	const states = after.flatMap((frame) =>
		frame.type === "system" && frame.subtype === "session_state_changed" ? [frame.state] : [],
	);
	return { opener: opener?.type === "system" ? opener.subtype : undefined, states };
}
