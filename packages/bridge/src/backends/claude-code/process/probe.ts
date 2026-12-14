/** A probe `query()` with an empty inbox: `initializationResult()`, then `close()` once it answered or failed (D7). */

import type { Options, Query, SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import { MAX_CATALOG_ITEMS } from "../../../contract";
import { boundList } from "../bounds";
import {
	type CliStartFailure,
	cliStartFailure,
	type StartupFailure,
	startupFailureOf,
} from "../models/startup-failures";
import type { Clock } from "../ports/time";
import type { ClaudeCodeServices } from "../services";
import { createInbox } from "./inbox";
import { type Deadline, initializeDeadline, initializedBy } from "./startup-wait";

const DRAIN_GRACE_MS = 3_000;

export interface ProbeAnswer {
	readonly init: SDKControlInitializeResponse;
	/** The names `reloadSkills()` lists: what `initialize.commands` does not say apart. */
	readonly skills: readonly string[];
}

export type ProbeOutcome =
	| { readonly kind: "answered"; readonly answer: ProbeAnswer }
	| { readonly kind: "failed"; readonly failure: CliStartFailure };

/**
 * `disableAllHooks` because a project's `SessionStart` hook would otherwise run for a probe (seen with the real CLI);
 * the CLI's env carries `CLAUDE_CODE_STARTUP_FAILURE_RESULTS` (D4), so a known refusal arrives as a `result` frame
 * carrying its `startup_failure_reason` instead of stderr alone (`SDKResultError.startup_failure_reason`).
 * The user's MCP servers do start for a probe: the settings are not narrowed (D5), only hooks are off.
 */
function probeOptions(services: ClaudeCodeServices, cliPath: string, cwd: string): Options {
	return {
		// No canUseTool or onElicitation, unlike a host's (D5): a probe runs no turn, so nothing can ask.
		cwd,
		env: { ...services.cliEnv },
		pathToClaudeCodeExecutable: cliPath,
		permissionMode: "default",
		persistSession: false,
		settings: { disableAllHooks: true },
		settingsDelivery: "argv",
	};
}

async function drain(query: Query, seen: { refusal?: StartupFailure }): Promise<void> {
	try {
		for await (const message of query) {
			if (message.type === "result") seen.refusal ??= startupFailureOf(message);
		}
	} catch {
		// The same failure rejects initializationResult(), which is where the probe reports it.
	}
}

function settled(work: Promise<void>, clock: Clock): Promise<void> {
	return new Promise((resolve) => {
		const cancel = clock.after(DRAIN_GRACE_MS, resolve);
		work.then(() => {
			cancel();
			resolve();
		});
	});
}

/** Skills are a refinement: a CLI that cannot list them, or is slow to, still gives its models and commands. */
function skillNames(query: Query): Promise<string[]> {
	return query.reloadSkills().then(
		(reloaded) =>
			boundList(
				reloaded.skills.map((skill) => skill.name),
				MAX_CATALOG_ITEMS,
			).items,
		() => [],
	);
}

async function answerOf(query: Query, deadline: Deadline): Promise<ProbeAnswer> {
	const init = await initializedBy(query, deadline);
	const skills = await Promise.race([skillNames(query), deadline.reached.then(() => [])]);
	return { init, skills };
}

function failed(error: unknown, startupFailure: StartupFailure | undefined): ProbeOutcome {
	return { kind: "failed", failure: cliStartFailure(error, startupFailure) };
}

/** `signal` aborts the probe: it stops waiting, and its CLI is closed before this resolves. */
export async function probeInitialize(
	services: ClaudeCodeServices,
	cwd: string,
	signal: AbortSignal,
): Promise<ProbeOutcome> {
	const { cli, clock } = services;
	if (!cli.found) return failed(new Error(`the Claude Code binary was not found: ${cli.reason}`), undefined);
	if (signal.aborted) return failed(new Error("the catalogue was closed"), undefined);
	const inbox = createInbox();
	const seen: { refusal?: StartupFailure } = {};
	const deadline = initializeDeadline(clock, signal);
	let query: Query | undefined;
	let drained: Promise<void> = Promise.resolve();
	let outcome: { readonly answer: ProbeAnswer } | { readonly error: unknown };
	try {
		query = services.sdk.query({ prompt: inbox.iterable, options: probeOptions(services, cli.path, cwd) });
		drained = drain(query, seen);
		outcome = { answer: await answerOf(query, deadline) };
	} catch (error) {
		outcome = { error };
	}
	deadline.cancel();
	inbox.end();
	query?.close();
	await settled(drained, clock);
	return "answer" in outcome ? { kind: "answered", answer: outcome.answer } : failed(outcome.error, seen.refusal);
}
