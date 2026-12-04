import type { TaskId } from "../ids";
import { canonical, expect, type LiveSession, type Rig } from "./conformance-harness";
import { abortAndConfirm } from "./rules-runs";

/**
 * A session that stops background tasks one at a time (`SessionControl.stopTask`): a stopped task leaves the list and
 * nothing else stops with it, neither the run nor the other tasks; a Stop of the run leaves the tasks running.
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
	await stopAndSeeItGo(live, second.id);
}

async function stopAndSeeItGo(live: LiveSession, id: TaskId): Promise<void> {
	const stopped = await live.control.stopTask?.(id);
	expect(stopped?.status === "accepted", `stopping background task ${id} was rejected`);
	await live.waitFor("background_tasks_changed", (event) => !event.tasks.some((task) => task.id === id));
}

function listsTask(live: LiveSession, id: TaskId): boolean {
	return live.reduced().backgroundTasks.some((task) => task.id === id);
}
