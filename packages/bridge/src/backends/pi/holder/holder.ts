/**
 * The holder of one hosted session's `pi` (`adapter-kit/holder/holder.ts`): `pi --mode rpc` as `PiProcess` starts it,
 * Pi's replay log, and Pi's own stop. A dialog still open when the holder stops gets Pi's default first, as a bridge's
 * own stop gives it (`InteractionDesk.expireAll`): no human can answer it any more, and an extension that waits on it
 * would otherwise hold Pi's shutdown until the ladder kills it.
 */

import {
	type HeldChild,
	HOLDER_CLOCK,
	type HolderClock,
	type HolderPlug,
	Holder as KitHolder,
	type HolderOptions as KitHolderOptions,
} from "../../../adapter-kit/holder/holder";
import { PiProcess, UNASKED_STOP_AFTER_EOF_MS } from "../rpc/child";
import { isRunDump } from "../rpc/jsonl";
import { HOLDER_VERSION, type HolderSpec } from "./protocol";
import { ReplayLog } from "./replay-log";

export interface HolderOptions extends Omit<KitHolderOptions, "plug"> {
	readonly spec: HolderSpec;
}

export class Holder extends KitHolder {
	constructor(options: HolderOptions) {
		super({ ...options, plug: piPlug(options.spec, options.clock ?? HOLDER_CLOCK) });
	}
}

function piPlug(spec: HolderSpec, clock: HolderClock): HolderPlug {
	const log = new ReplayLog(() => clock.now());
	return {
		version: HOLDER_VERSION,
		log,
		sessionId: () => spec.sessionId,
		start: (records) =>
			new PiProcess({ cliPath: spec.cliPath, args: spec.args, cwd: spec.cwd, env: spec.env }, records),
		hello: () => ({ extension: spec.extension }),
		meta: (child: HeldChild | undefined) => ({
			...(child?.pid !== undefined && { piPid: child.pid }),
			file: spec.file,
			cwd: spec.cwd,
			startedAt: Date.now(),
			extension: spec.extension,
		}),
		metaKey: () => spec.sessionId,
		stopping: (child) => {
			for (const id of log.openAsks()) {
				log.resolved(id);
				child.write(`${JSON.stringify({ type: "extension_ui_response", id, cancelled: true })}\n`);
			}
		},
		tellsOversized: (item) => !isRunDump(item),
		unaskedStopAfterEofMs: UNASKED_STOP_AFTER_EOF_MS,
	};
}
