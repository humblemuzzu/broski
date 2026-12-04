/**
 * What a Claude Code holder and a bridge hand each other: the launch spec on the holder's stdin, the `holder.json` it
 * writes and what its hello adds to the kit's. The CLI's stream-json records start with `type`, so the holder's own
 * frames never collide with them.
 */

import { z } from "zod";
import type { HelloFrame } from "../../../adapter-kit/holder/protocol";
import { HOLDER_VERSION } from "./protocol";

/**
 * What the bridge writes once on the holder's stdin: the command, arguments, folder and environment the SDK would have
 * spawned `claude` with (`Options.spawnClaudeCodeProcess`), which hold secrets, so never argv nor a file. `sessionId` is
 * the one the CLI starts on and names the holder's directory; the bridge's MCP token is handed back to the bridge that
 * takes the holder over, which admits it again for the CLI that still quotes it.
 */
export const HolderSpec = z.strictObject({
	version: z.literal(HOLDER_VERSION),
	sessionId: z.string().min(1),
	cwd: z.string().min(1),
	command: z.string().min(1),
	args: z.array(z.string()),
	env: z.record(z.string(), z.string()),
	mcpToken: z.string().min(1).optional(),
});
export type HolderSpec = z.infer<typeof HolderSpec>;

/**
 * `holder.json`. `sessionId` is the one the CLI holds now, which `/clear` moves; `running` tells a later bridge that a
 * holder which died with its CLI left a turn interrupted. Nobody signals a pid read here.
 */
export const HolderMeta = z.object({
	holderVersion: z.literal(HOLDER_VERSION),
	pid: z.int().positive(),
	cliPid: z.int().positive().optional(),
	sessionId: z.string().min(1),
	cwd: z.string().min(1),
	running: z.boolean(),
});
export type HolderMeta = z.infer<typeof HolderMeta>;

const HelloFields = z.object({
	cliPid: z.int().positive().optional(),
	mcpToken: z.string().min(1).optional(),
	runPrompt: z.string().min(1).optional(),
});

/** What a Claude Code holder's hello says beside the kit's fields. */
export interface HeldHello {
	readonly sessionId: string;
	readonly truncated: boolean;
	readonly cliPid?: number;
	readonly mcpToken?: string;
	/** The send that began the run under way, when a prompt did. */
	readonly runPrompt?: string;
}

/** Undefined for a holder of another version, which this bridge cannot take over. */
export function heldHelloOf(hello: HelloFrame): HeldHello | undefined {
	if (hello.version !== HOLDER_VERSION) return undefined;
	const fields = HelloFields.safeParse(hello.frame);
	if (!fields.success) return undefined;
	return { sessionId: hello.sessionId, truncated: hello.truncated, ...fields.data };
}

export function parseSpec(text: string): HolderSpec | undefined {
	try {
		const parsed = HolderSpec.safeParse(JSON.parse(text));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}
