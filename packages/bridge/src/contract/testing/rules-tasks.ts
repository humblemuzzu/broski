import type { TaskId } from "../ids";
import { canonical, expect, type LiveSession, type Rig } from "./conformance-harness";
import { abortAndConfirm } from "./rules-runs";

/**
 * A session that stops background tasks one at a time (`SessionControl.stopTask`): a stopped task leaves the list and
 * nothing else stops with it, neither the run nor the other tasks; a Stop of the run leaves the tasks running, whether
 * it comes mid-answer or once the answer is over and only the tasks keep the run open.
 */
export async function backgroundTasksStopOneAtATime(rig: Rig): Promise<void> {
	const live = await rig.openNew();
	if (!live.control.stopTask) return;
	await rig.arrange(live.ref, { kind: "background" });
	const started = await live.prompt("Leave two tasks running in the background.");
	expect(started.status === "accepted" && started.disposition === "started", "the run did not start");
	const listed = await live.waitFor("background_tasks_changed", (event) => event.tasks.length >= 2);
	const [first, second] = listed.tasks;
	if (first === undefined || second === undefined) return;
	await stopAndSeeItGo(live, first.id);
	expect(live.reduced().run !== undefined, "stopping a background task ended the run");
	expect(listsTask(live, second.id), "stopping one background task stopped another");
	const again = await live.control.stopTask?.(first.id);
	expect(
		again?.status === "rejected" && again.rejection.code === "not_found",
		`stopping a task that is not listed must be rejected not_found: ${canonical(again)}`,
	);
	await abortAndConfirm(live);
	await rig.driver.quiesce();
	expect(listsTask(live, second.id), "a Stop of the run stopped a background task");
	await abortOnceTheAnswerIsOver(rig, live, second.id);
	await stopAndSeeItGo(live, second.id);
}

/**
 * A run answers while `task` runs on. A backend may keep the run open until its background work ends (Claude Code's
 * waits for its background agents); a Stop then ends it `aborted` and leaves the task running.
 */
async function abortOnceTheAnswerIsOver(rig: Rig, live: LiveSession, task: TaskId): Promise<void> {
	await rig.arrange(live.ref, { kind: "reply" });
	const mark = live.recorder.items.length;
	const started = await live.prompt("Answer while the task runs.");
	expect(started.status === "accepted" && started.disposition === "started", "the run did not start");
	const answer = await live.waitFor("block_started", (event) => event.kind === "text", mark);
	await live.waitFor("block_finished", (event) => event.blockId === answer.blockId, mark);
	await rig.driver.quiesce();
	if (live.reduced().run === undefined) return;
	await abortAndConfirm(live);
	await rig.driver.quiesce();
	expect(listsTask(live, task), "a Stop of a run whose answer was over stopped a background task");
}

async function stopAndSeeItGo(live: LiveSession, id: TaskId): Promise<void> {
	const stopped = await live.control.stopTask?.(id);
	expect(stopped?.status === "accepted", `stopping background task ${id} was rejected`);
	await live.waitFor("background_tasks_changed", (event) => !event.tasks.some((task) => task.id === id));
}

function listsTask(live: LiveSession, id: TaskId): boolean {
	return live.reduced().backgroundTasks.some((task) => task.id === id);
}
