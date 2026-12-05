/**
 * `tool_result_meta`, which the SDK does not declare (D18): a live `user` frame carries it, and `getSessionMessages` adds
 * it to a history entry from the denial the transcript stored (0.3.336 `sdk.mjs`, for an entry with one tool result):
 * `[{id, non_execution_kind?, refused_by?, permission_decision?: {decision, source}, …}]` (recorded live in
 * `fixtures/frames/permission-deny.jsonl`). A call was refused when its permission was rejected, when `refused_by` names
 * what refused it (`hook`, `rule`, `dont_ask`, `auto_mode`), or when its `non_execution_kind` is a permission rule's or
 * auto mode's. `user-rejected` is no refusal by itself: the CLI writes it on a call stopped while running too
 * (`fixtures/frames/interrupt-mid-tool.jsonl`), so the wording decides then (`tool-outcome.ts`).
 */

import { z } from "zod";

const ResultMeta = z.array(
	z.looseObject({
		id: z.string(),
		non_execution_kind: z.string().optional().catch(undefined),
		refused_by: z.string().optional().catch(undefined),
		permission_decision: z.looseObject({ decision: z.string() }).optional().catch(undefined),
	}),
);

type Meta = z.infer<typeof ResultMeta>[number];

function refused(meta: Meta): boolean {
	const kind = meta.non_execution_kind;
	return (
		meta.permission_decision?.decision === "reject" ||
		meta.refused_by !== undefined ||
		kind === "permission-rule" ||
		kind?.startsWith("automode-") === true
	);
}

/** The tool use ids whose call was refused; none when the frame or entry carries no readable metadata. */
export function refusedToolUseIds(frame: object): ReadonlySet<string> {
	if (!("tool_result_meta" in frame)) return new Set();
	const parsed = ResultMeta.safeParse(frame.tool_result_meta);
	if (!parsed.success) return new Set();
	return new Set(parsed.data.flatMap((meta) => (refused(meta) ? [meta.id] : [])));
}
