/**
 * Where a test's Claude Code backend keeps its sessions' holders (D32): under the test's temp dir, each started from
 * source as a bridge run from source starts one (`server/holder-command.ts`). A backend lets a holder with work under
 * way go on at its `dispose`, so a test's cleanup stops what is left (`stopHolders`).
 */

import { join, resolve } from "node:path";
import type { HolderSetup } from "../../../adapter-kit/holder/link";
import { HOLDER_SUBCOMMAND } from "../../../backends/claude-code/holder/protocol";

export const CC_HOLDER_COMMAND: readonly string[] = [
	process.execPath,
	resolve(import.meta.dir, "../../../backends/claude-code/holder/main.ts"),
	HOLDER_SUBCOMMAND,
];

/** A unix socket path is at most 103 bytes on macOS: the root is kept short under `dir`. */
export function testHolders(dir: string): HolderSetup {
	return { root: join(dir, "h"), command: CC_HOLDER_COMMAND };
}
