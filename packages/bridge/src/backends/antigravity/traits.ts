/**
 * The capabilities Antigravity CLI 1.5.24 declares over `agy acp` (plus official CLI subcommands).
 * `fork` uses ACP `session/fork` (whole-session fork); `delete` uses `agy conversations clean --yes <id>`.
 * `steer` is agy's own: a second `session/prompt` mid-turn steers the turn (`live/turns.ts`); `queue` is the core's.
 */

import type { BackendMeta, BackendTraits } from "../../contract";

export const ANTIGRAVITY_META: BackendMeta = {
	displayName: "Antigravity",
	accentHex: "#1A73E8",
	iconHint: "antigravity",
};

export const ANTIGRAVITY_TRAITS: BackendTraits = {
	streamText: true,
	streamThinking: true,
	promptModes: ["start", "steer"],
	attachments: ["image"],
	commands: true,
	queue: false,
	/**
	 * Questions first: agy asks them whatever the user's own permission policy, which may run every tool unasked, and the
	 * conformance kit holds its runs on the first kind declared.
	 */
	interactions: ["questions", "tool_permission"],
	thinking: true,
	children: false,
	usage: true,
	planProposals: false,
	externalLive: false,
	extensions: [],
};
