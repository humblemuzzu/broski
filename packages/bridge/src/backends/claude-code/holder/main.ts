/**
 * Claude Code's holder process: `<bridge> __cc-holder <dir>` (`adapter-kit/holder/main.ts`). Run as the bridge binary
 * itself (`src/index.ts`, `src/bootstrap.ts`) or, from source, as this file.
 */

import { runHolder as runKitHolder } from "../../../adapter-kit/holder/main";
import { Holder } from "./holder";
import { HOLDER_SUBCOMMAND } from "./protocol";
import { parseSpec } from "./records";

export function runHolder(argv: readonly string[] = process.argv): Promise<never> {
	return runKitHolder(
		HOLDER_SUBCOMMAND,
		(dir, text) => {
			const spec = parseSpec(text);
			return spec === undefined ? undefined : new Holder({ dir, spec });
		},
		argv,
	);
}

if (import.meta.main) void runHolder();
