import { type Mutant, mutantsOf } from "./mutant";

/** Mutants of the core's workspace rules: answers fitted by size. */
export const WORKSPACE_MUTANTS: Mutant[] = [
	...mutantsOf("core/workspace-handler.ts", [
		{
			name: "workspace: an answer too large for the link is not read again smaller",
			find: "await pageWithinFrame(ctx.maxFrameBytes, initial(request), async (size) =>\n\t\t\t\tanswer(request, await run(target, size)),\n\t\t\t),",
			replace: "answer(request, await run(target, initial(request))),",
		},
	]),
];
