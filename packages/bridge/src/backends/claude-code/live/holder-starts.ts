/**
 * How a host's CLI comes to be held (`holder/`): a new holder for each launch, given what the SDK would have spawned,
 * or the holder an earlier bridge left running, taken over.
 */

import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { attachHolder } from "../../../adapter-kit/holder/holders";
import { HolderLink, type HolderSetup } from "../../../adapter-kit/holder/link";
import { rejected } from "../../../adapter-kit/rejections";
import type { Rejected, SessionId } from "../../../contract";
import { holderOf } from "../holder/holders";
import { HOLDER_VERSION } from "../holder/protocol";
import { type HeldHello, heldHelloOf } from "../holder/records";
import type { HolderLaunch } from "./held-process";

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
}

/** A new holder runs the CLI the SDK would have spawned, on the session as it stands at the spawn. */
export function launching(setup: HolderSetup, session: () => HeldSession): HolderLaunch {
	return async (spawn: SpawnOptions) => {
		const { sessionId, cwd, mcpToken } = session();
		const launched = await HolderLink.launch(setup, {
			version: HOLDER_VERSION,
			sessionId,
			cwd,
			command: spawn.command,
			args: spawn.args,
			env: definedEnv(spawn.env),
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
 * The holder whose CLI holds `sessionId`, attached; undefined when none runs. One that does not greet may still run the
 * CLI on the session, so the session is refused rather than started a second time.
 */
export async function attachHeld(setup: HolderSetup, sessionId: SessionId): Promise<Held | Rejected | undefined> {
	const dir = holderOf(setup.root, sessionId);
	if (dir === undefined) return undefined;
	const attached = await attachHolder(dir, (hello) => heldHelloOf(hello)?.sessionId === sessionId);
	if (attached === "silent")
		return rejected("busy", "the session's Claude Code is running but not answering yet; try again");
	if (attached === undefined) return undefined;
	const hello = heldHelloOf(attached.hello);
	return hello === undefined ? undefined : { link: attached.link, hello };
}

function definedEnv(env: SpawnOptions["env"]): Record<string, string> {
	const defined: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined) defined[name] = value;
	return defined;
}
