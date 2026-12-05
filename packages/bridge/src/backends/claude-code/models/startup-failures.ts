/** Why the CLI refused to start, in the phone's words: keyed by `startup_failure_reason`, never by the CLI's text. */

import {
	ORG_POLICY_LIMIT_PREFIXES,
	type SDKResultMessage,
	type SDKStartupFailureReason,
} from "@anthropic-ai/claude-agent-sdk";
import { rejected } from "../../../adapter-kit/rejections";
import { type ErrorCode, MAX_PATH_CHARS, type Rejected, type RejectionCode } from "../../../contract";
import { phoneText } from "../phone-text";

/** `auth`: signing in again (or an admin) is the fix; `missing`: what the start names is not there. */
type RefusalKind = "auth" | "missing" | "refused";

const REJECTION_CODES: { readonly [K in RefusalKind]: RejectionCode } = {
	auth: "auth",
	missing: "not_found",
	refused: "backend_error",
};

/** `ErrorCode` has no `not_found`: a conversation the CLI cannot load leaves it unable to run; the request was fine. */
const RUN_CODES: { readonly [K in RefusalKind]: ErrorCode } = {
	auth: "auth",
	missing: "backend_unavailable",
	refused: "backend_unavailable",
};

interface StartupRefusal {
	readonly text: string;
	readonly kind: RefusalKind;
}

/**
 * The SDK passes `--await-initialize` when a host's launch carries the bridge's MCP server (`mcpServersDelivery:
 * "initialize"`) and writes that request first, so `initialize_not_first` means a wrapper script read or changed it;
 * the bridge never passes `--managed-settings-in-initialize`, so `managed_settings_not_delivered` comes from a wrapper.
 */
const REFUSALS: { readonly [R in SDKStartupFailureReason]: StartupRefusal } = {
	org_pin_api_key_conflict: {
		text: "Your organization requires a Claude sign-in, but an Anthropic API key or auth token is configured instead. Remove the key, then run `claude` in a terminal on this computer and sign in.",
		kind: "auth",
	},
	provider_not_allowed: {
		text: "Your organization's policy does not allow the API provider Claude Code is set up for.",
		kind: "refused",
	},
	org_verify_failed: {
		text: "Claude Code could not verify your organization's sign-in: a network problem, or the sign-in was revoked.",
		kind: "refused",
	},
	org_pin_mismatch: {
		text: "You are signed in to an organization your policy does not allow.",
		kind: "auth",
	},
	managed_settings_invalid: {
		text: "Your organization's managed settings could not be read, or they block every model Claude Code could use.",
		kind: "refused",
	},
	remote_settings_required_unavailable: {
		text: "Settings your organization requires could not be loaded.",
		kind: "refused",
	},
	gateway_signin_required: {
		text: "The gateway ended your sign-in. Sign in again.",
		kind: "auth",
	},
	gateway_access_denied: {
		text: "The gateway refused managed settings for this account.",
		kind: "refused",
	},
	proxy_invalid: {
		text: "A proxy setting (HTTPS_PROXY, HTTP_PROXY or similar) is not a complete URL.",
		kind: "refused",
	},
	temp_dir_unusable: {
		text: "Claude Code's temporary directory is unsafe or could not be created.",
		kind: "refused",
	},
	cwd_unavailable: {
		text: "The working folder was deleted, moved or cannot be read.",
		kind: "refused",
	},
	shell_tool_missing: { text: "No shell tool is available on this machine.", kind: "refused" },
	session_held_by_background: {
		text: "That conversation is running as a background session.",
		kind: "refused",
	},
	worktree_resume_refused: {
		text: "The session's worktree failed its safety checks.",
		kind: "refused",
	},
	worktree_unverified: {
		text: "The session's worktree could not be verified right now. Try again.",
		kind: "refused",
	},
	cli_version_too_old: {
		text: "This Claude Code version is older than the minimum Anthropic requires. Update it.",
		kind: "refused",
	},
	bypass_root: { text: "Bypass permissions mode cannot run as root.", kind: "refused" },
	org_config_required_unavailable: {
		text: "Your organization requires its policy and settings before a session starts, and they could not be loaded. Try again.",
		kind: "refused",
	},
	org_config_refused: {
		text: "Anthropic refused your organization's policy and settings for this sign-in. Sign in again, or ask your admin.",
		kind: "auth",
	},
	sandbox_required_unavailable: {
		text: "A sandbox is required but cannot run here, for example because bubblewrap is missing.",
		kind: "refused",
	},
	initialize_not_first: {
		text: "Claude Code did not get the bridge's start request first. If `claude` on this computer is a wrapper script, it must pass its input through unchanged.",
		kind: "refused",
	},
	config_file_invalid: {
		text: "A Claude Code configuration file is not valid JSON, so Claude Code will not start. Run `claude` in a terminal on this computer to see which file and how to repair it.",
		kind: "refused",
	},
	managed_settings_not_delivered: {
		text: "Claude Code was started expecting managed settings it did not get. If `claude` on this computer is a wrapper script, check the options it adds.",
		kind: "refused",
	},
	initialize_fields_not_delivered: {
		text: "Claude Code was started expecting settings through initialize that did not match its flags. If `claude` on this computer is a wrapper script, check the options it adds.",
		kind: "refused",
	},
	sideload_flags_disabled: {
		text: "Your organization's managed settings do not allow a launch that brings its own MCP servers, plugins or agents.",
		kind: "refused",
	},
	resume_target_not_found: {
		text: "This conversation's file is missing or cannot be read right now.",
		kind: "missing",
	},
	consumer_terms_review_in_terminal: {
		text: "Anthropic's updated Consumer Terms need your answer. Run `claude` in a terminal on this computer once to review them.",
		kind: "auth",
	},
	consumer_terms_accept_on_web: {
		text: "Anthropic's updated Consumer Terms need to be accepted on claude.ai before Claude Code can start.",
		kind: "auth",
	},
	org_signin_ended: {
		text: "Your organization sign-in has ended. Run `claude` in a terminal on this computer and sign in again; logging out first would delete your saved MCP and plugin logins.",
		kind: "auth",
	},
};

/** Why the CLI would not start; the file to repair, or the page to accept the terms on, when the result names one. */
export interface StartupFailure {
	readonly reason: SDKStartupFailureReason;
	readonly configFile?: string;
	readonly termsUrl?: string;
}

/** What went wrong starting the CLI, for a probe or a host. */
export interface CliStartFailure {
	/** The SDK's or the CLI's own words; shown only when no known reason explains it. */
	readonly message: string;
	readonly startupFailure?: StartupFailure;
}

const MAX_FAILURE_CHARS = 500;
const HTTPS_URL = /https:\/\/[^\s<>"'`]+/;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

/** `errors` has no URL field: the first https URL in its text, and nothing else from it, reaches the phone. */
function termsUrlOf(errors: readonly unknown[]): string | undefined {
	for (const line of errors) {
		if (typeof line !== "string") continue;
		const found = HTTPS_URL.exec(phoneText(line))?.[0].replace(TRAILING_PUNCTUATION, "");
		if (found !== undefined && found.length <= MAX_PATH_CHARS && URL.canParse(found)) return found;
	}
	return undefined;
}

/** The refusal a result frame carries; undefined for every other result. */
export function startupFailureOf(result: SDKResultMessage): StartupFailure | undefined {
	if (result.subtype === "success" || result.startup_failure_reason === undefined) return undefined;
	const reason = result.startup_failure_reason;
	const configFile = result.invalid_config_file?.path;
	const termsUrl =
		reason === "consumer_terms_accept_on_web" && Array.isArray(result.errors) ? termsUrlOf(result.errors) : undefined;
	return {
		reason,
		...(configFile !== undefined && { configFile }),
		...(termsUrl !== undefined && { termsUrl }),
	};
}

/** `error` is what the SDK threw; `startupFailure` the refusal its result frame carried, when one came. */
export function cliStartFailure(error: unknown, startupFailure: StartupFailure | undefined): CliStartFailure {
	const message = error instanceof Error ? error.message : String(error);
	return { message: phoneText(message, MAX_FAILURE_CHARS), ...(startupFailure && { startupFailure }) };
}

/** The CLI's org-policy sentence, from where it starts: the SDK wraps an error result's text in its own words. */
function orgPolicyText(message: string): string | undefined {
	for (const prefix of ORG_POLICY_LIMIT_PREFIXES) {
		const at = message.indexOf(prefix);
		if (at >= 0) return message.slice(at);
	}
	return undefined;
}

/** A reason a newer CLI added is not in the table: frames may be newer than the types. */
function refusalOf(reason: SDKStartupFailureReason): StartupRefusal | undefined {
	return Object.hasOwn(REFUSALS, reason) ? REFUSALS[reason] : undefined;
}

function kindOf(reason: SDKStartupFailureReason): RefusalKind {
	return refusalOf(reason)?.kind ?? "refused";
}

export function refusalText(failure: StartupFailure): string {
	if (failure.reason === "config_file_invalid" && failure.configFile !== undefined) {
		const file = phoneText(failure.configFile, MAX_PATH_CHARS);
		return `Claude Code will not start: its configuration file ${file} is not valid JSON. Fix the JSON in that file, or move it aside to start with default settings.`;
	}
	if (failure.reason === "consumer_terms_accept_on_web" && failure.termsUrl !== undefined) {
		return `Anthropic's updated Consumer Terms need to be accepted before Claude Code can start: accept them at ${failure.termsUrl}, then try again.`;
	}
	return refusalOf(failure.reason)?.text ?? `Claude Code could not start (${failure.reason}).`;
}

/** The code of a run whose turn the CLI refused to start. */
export function refusalErrorCode(failure: StartupFailure): ErrorCode {
	return RUN_CODES[kindOf(failure.reason)];
}

export function failureText(failure: CliStartFailure): string {
	if (failure.startupFailure !== undefined) return refusalText(failure.startupFailure);
	return orgPolicyText(failure.message) ?? `Claude Code could not start: ${failure.message}`;
}

function failureCode(failure: CliStartFailure): RejectionCode {
	return failure.startupFailure === undefined
		? "backend_error"
		: REJECTION_CODES[kindOf(failure.startupFailure.reason)];
}

/** What `open`, `prompt` and the catalogue's reads answer when the CLI would not start. */
export function startRejected(failure: CliStartFailure): Rejected {
	return rejected(failureCode(failure), failureText(failure));
}
