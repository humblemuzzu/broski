/**
 * Stopping one background task (D9): `Query.stopTask`, the `stop_task` control request. The CLI's own frames end it
 * (`task_notification` with status `stopped`, then `background_tasks_changed` without it), so nothing is emitted here.
 */

import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { ACCEPTED, CLOSED, rejected } from "../../../adapter-kit/rejections";
import type { ActionResult, TaskId } from "../../../contract";
import { clip } from "../bounds";
import type { SessionEmitter } from "../ports/live";
import { errorText } from "./error-text";

export interface StopTaskDeps {
	readonly live: SessionEmitter;
	/** The running process's query; a task outlives no process. */
	readonly query: () => Query | undefined;
	readonly closed: () => boolean;
}

export async function stopTask(deps: StopTaskDeps, id: TaskId): Promise<ActionResult> {
	if (deps.closed()) return CLOSED;
	const query = deps.query();
	const listed = deps.live.snapshot().backgroundTasks.some((task) => task.id === id);
	if (!listed || query === undefined) return rejected("not_found", `no background task ${clip(id, 64)}`);
	try {
		await query.stopTask(id);
		return ACCEPTED;
	} catch (error) {
		return rejected("backend_error", `the task could not be stopped: ${errorText(error)}`);
	}
}
