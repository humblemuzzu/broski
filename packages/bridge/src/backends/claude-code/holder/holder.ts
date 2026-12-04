/**
 * The holder of one hosted session's `claude` (`adapter-kit/holder/holder.ts`): the CLI as the SDK would have spawned
 * it, on the kit's stdio child, and Claude Code's replay log. A bridge's own close runs the SDK's ladder through the
 * holder (`eof`, then `signal`); the holder's own stop (`broski stop`, the orphan deadline) runs the kit's. Nothing is
 * answered for anyone: a CLI still asking when its stdin closes ends without an answer.
 */

import {
	type HeldChild,
	HOLDER_CLOCK,
	type HolderClock,
	type HolderPlug,
	Holder as KitHolder,
	type HolderOptions as KitHolderOptions,
} from "../../../adapter-kit/holder/holder";
import { StdioChild } from "../../../adapter-kit/stdio-child";
import { HOLDER_VERSION } from "./protocol";
import type { HolderSpec } from "./records";
import { ReplayLog } from "./replay-log";

export interface HolderOptions extends Omit<KitHolderOptions, "plug"> {
	readonly spec: HolderSpec;
}

export class Holder extends KitHolder {
	constructor(options: HolderOptions) {
		super({ ...options, plug: claudePlug(options.spec, options.clock ?? HOLDER_CLOCK) });
	}
}

function claudePlug(spec: HolderSpec, clock: HolderClock): HolderPlug {
	const log = new ReplayLog(() => clock.now(), spec.sessionId);
	return {
		version: HOLDER_VERSION,
		log,
		sessionId: () => log.sessionId,
		start: (records) =>
			new StdioChild({ executable: spec.command, args: spec.args, cwd: spec.cwd, env: spec.env }, records),
		hello: (child: HeldChild | undefined) => {
			const runPrompt = log.runPrompt();
			return {
				...(child?.pid !== undefined && { cliPid: child.pid }),
				...(spec.mcpToken !== undefined && { mcpToken: spec.mcpToken }),
				...(runPrompt !== undefined && { runPrompt }),
			};
		},
		meta: (child: HeldChild | undefined) => ({
			...(child?.pid !== undefined && { cliPid: child.pid }),
			sessionId: log.sessionId,
			cwd: spec.cwd,
			running: log.running,
		}),
		metaKey: () => `${log.sessionId} ${log.running}`,
		stopping: () => undefined,
		tellsOversized: () => true,
	};
}
