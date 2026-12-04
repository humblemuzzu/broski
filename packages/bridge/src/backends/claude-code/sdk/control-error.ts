/**
 * The `error_code` of a control request the CLI refused. `sdk.mjs` sets it on the `Error` it rejects with, as
 * `errorCode` (only a code matching `^[a-z][a-z0-9_]{0,63}$`); `sdk.d.ts` names the field for `reloadPlugins` alone.
 */

/** `set_permission_mode`'s refusals, as the 2.1.336 binary lists them. */
const MODE_REFUSALS: ReadonlySet<string> = new Set([
	"invalid_mode",
	"bypass_restricted",
	"bypass_disabled",
	"bypass_not_launched",
	"auto_mode_settings",
	"auto_mode_circuit_breaker",
	"auto_mode_fast_mode",
	"auto_mode_model",
	"auto_mode_unavailable",
]);

function controlErrorCode(error: unknown): string | undefined {
	if (!(error instanceof Error) || !("errorCode" in error)) return undefined;
	return typeof error.errorCode === "string" ? error.errorCode : undefined;
}

/** The CLI would not take the mode (its message says why), as opposed to a request that failed on the way. */
export function isModeRefusal(error: unknown): boolean {
	const code = controlErrorCode(error);
	return code !== undefined && MODE_REFUSALS.has(code);
}
