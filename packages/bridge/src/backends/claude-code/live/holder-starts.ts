/**
 * How a host's CLI comes to be held (`holder/`): a new holder for each launch, given what the SDK would have spawned,
 * or the holder an earlier bridge left running, taken over. The CLI of a holder that is gone is never left beside a
 * new one (`endLeftAgent`).
 */

import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { attachHolder, holderDirFor, holderGone } from "../../../adapter-kit/holder/holders";
import { endLeftAgent } from "../../../adapter-kit/holder/left-agent";
import { HolderLink, type HolderSetup } from "../../../adapter-kit/holder/link";
import { rejected } from "../../../adapter-kit/rejections";
import { STOP_BUDGET_MS } from "../../../adapter-kit/stdio-child";
import type { Rejected, SessionId } from "../../../contract";
import { readMeta } from "../holder/holders";
import { HOLDER_VERSION } from "../holder/protocol";
import { type HeldHello, type HeldSettings, heldHelloOf } from "../holder/records";
import type { HolderLaunch } from "./held-process";
import { CLI_TERM_GRACE_MS } from "./shutdown";

/** A holder an earlier bridge left, attached, with what its hello said. */
export interface Held {
	readonly link: HolderLink;
	readonly hello: HeldHello;
}

/** What a launch's holder is told of the session beside the SDK's spawn. */
export interface HeldSession {
	readonly sessionId: SessionId;
	readonly cwd: string;
	readonly mcpToken: string | undefined;
	readonly settings: HeldSettings;
}

/** A new holder runs the CLI the SDK would have spawned, on the session as it stands at the spawn. */
export function launching(setup: HolderSetup, session: () => HeldSession): HolderLaunch {
	return async (spawn: SpawnOptions) => {
		const { sessionId, cwd, mcpToken, settings } = session();
		const launched = await HolderLink.launch(setup, {
			version: HOLDER_VERSION,
			sessionId,
			cwd,
			command: spawn.command,
			args: spawn.args,
			env: definedEnv(spawn.env),
			settings,
			...(mcpToken !== undefined && { mcpToken }),
		});
		if (typeof launched === "string") return launched;
		const cliPid = heldHelloOf(launched.hello)?.cliPid;
		return { link: launched.link, ...(cliPid !== undefined && { cliPid }) };
	};
}

/** The CLI a holder already runs: the SDK's spawn is not made, the query joins it. */
export function adopted(held: Held): HolderLaunch {
	const { cliPid } = held.hello;
	return async () => ({ link: held.link, ...(cliPid !== undefined && { cliPid }) });
}

/**
 * The longest a holder takes to stop its CLI and go: the kit's ladder, then up to 5 s for an attached bridge to take
 * the exit (`adapter-kit/holder/holder.ts`, `tellAndEnd`).
 */
const HOLDER_STOP_MS = STOP_BUDGET_MS + 5_000;

/**
 * What to do about a holder stopping its CLI, which takes no more input: `wait` until it is gone, so an open can start
 * the session anew; `refuse` it at once where nothing would start (a lost socket's takeover) or where a bridge's start
 * would re-run an interrupted turn beside the CLI still stopping.
 */
export type WhileStopping = "wait" | "refuse";

/**
 * The holder whose CLI holds `sessionId`, attached; undefined when none runs, its CLI ended if it outlived its holder.
 * One that does not greet may still run the CLI on the session, and one stopping its CLI runs it until it has, so the
 * session is refused rather than started a second time; one that stops is waited for if `whileStopping` says so.
 */
export async function attachHeld(
	setup: HolderSetup,
	sessionId: SessionId,
	whileStopping: WhileStopping,
): Promise<Held | Rejected | undefined> {
	const dir = holderDirFor(setup.root, sessionId);
	if (dir === undefined) return undefined;
	const left = readMeta(dir);
	const attached = await attachHolder(dir, (hello) => heldHelloOf(hello)?.sessionId === sessionId);
	if (attached === "silent")
		return rejected("busy", "the session's Claude Code is running but not answering yet; try again");
	if (attached === "stopping") {
		if (whileStopping === "wait" && (await holderGone(dir, HOLDER_STOP_MS))) return undefined;
		return rejected("busy", "the session's Claude Code is still shutting down; try again");
	}
	if (attached === undefined) {
		if (left?.cliPid !== undefined && left.agentStart !== undefined) {
			await endLeftAgent(left.cliPid, left.agentStart, CLI_TERM_GRACE_MS);
		}
		return undefined;
	}
	const hello = heldHelloOf(attached.hello);
	return hello === undefined ? undefined : { link: attached.link, hello };
}

function definedEnv(env: SpawnOptions["env"]): Record<string, string> {
	const defined: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined) defined[name] = value;
	return defined;
}
