/** The environment of every CLI the adapter starts (D4); `Options.env` replaces the whole environment. */

import { ORPHAN_LIMITS } from "../../../adapter-kit/holder/orphan-policy";

export interface CliEnvInput {
	/** The bridge's login-shell environment. */
	readonly base: Readonly<Record<string, string>>;
	/** `broski/<version>`. */
	readonly clientApp: string;
}

/** The SDK stamps these only when absent; inherited from a terminal `claude`, they would mark sessions `cli`. */
const STAMPED_BY_THE_SDK = new Set(["CLAUDE_CODE_ENTRYPOINT", "CLAUDE_AGENT_SDK_VERSION"]);

export function cliEnv(input: CliEnvInput): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(input.base)) if (!STAMPED_BY_THE_SDK.has(key)) env[key] = value;
	env.CLAUDE_AGENT_SDK_CLIENT_APP = input.clientApp;
	env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
	env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS = "1";
	return env;
}

/**
 * Added for the one launch that goes on with a turn a holder's death left interrupted (D32): the CLI re-runs that turn
 * as it resumes the session, its frames saying `resume_reason: "bridge_restart"` (`integration/bridge_restart.test.ts`).
 * A turn older than a holder would itself have kept an unattended run going is left alone; a turn the person stopped
 * the CLI never re-runs (CLI 2.1.336).
 */
export const RESUME_INTERRUPTED_TURN_ENV: Readonly<Record<string, string>> = {
	CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
	CLAUDE_CODE_RESUME_REASON: "bridge_restart",
	CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: String(ORPHAN_LIMITS.runningMs),
};
