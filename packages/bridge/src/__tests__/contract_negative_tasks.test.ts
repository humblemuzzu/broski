import { describe, test } from "bun:test";
import type { OpenSession, SessionControl } from "../contract/backend";
import type { ActionResult } from "../contract/input";
import { backgroundTasksStopOneAtATime } from "../contract/testing/rules-tasks";
import {
	accepted,
	breakControl,
	breakDriver,
	breakSessions,
	breakStream,
	fails,
	refused,
} from "./helpers/broken-adapters";

/** Every task the session lists, stopped through its own control. */
async function stopEvery(session: OpenSession, control: SessionControl): Promise<void> {
	for (const task of session.snapshot().backgroundTasks) await control.stopTask?.(task.id);
}

/** The active run has a finished text block and nothing open: what is left of it is the background work. */
function answered(session: OpenSession): boolean {
	const { run, blocks, tools } = session.snapshot();
	const text = run?.items.some((item) => item.kind === "block" && item.block === "text") ?? false;
	return text && blocks.length === 0 && tools.length === 0;
}

/** The session's `abort` replaced by `abort`, which may call the real one. */
function breakAbort(abort: (session: OpenSession, control: SessionControl) => Promise<ActionResult>) {
	return breakSessions((session) => {
		const control = session.control;
		return control ? { ...session, control: { ...control, abort: () => abort(session, control) } } : session;
	});
}

describe("the background task rule fails", () => {
	test("for a stop that is rejected", () =>
		fails(
			breakControl(() => ({ stopTask: async () => refused })),
			backgroundTasksStopOneAtATime,
			/stopping background task watch was rejected/,
		));

	test("for a stop that changes nothing", () =>
		fails(
			breakControl(() => ({ stopTask: async () => accepted })),
			backgroundTasksStopOneAtATime,
			/timed out .* background_tasks_changed/,
		));

	test("for a stop that ends the run", () =>
		fails(
			breakControl((control) => ({
				stopTask: async (id) => {
					const stopped = await control.stopTask?.(id);
					await control.abort();
					return stopped ?? refused;
				},
			})),
			backgroundTasksStopOneAtATime,
			/stopping a background task ended the run/,
		));

	test("for a stop that takes every task with it", () =>
		fails(
			breakSessions((session) => {
				const control = session.control;
				if (!control) return session;
				return {
					...session,
					control: {
						...control,
						stopTask: async () => {
							await stopEvery(session, control);
							return accepted;
						},
					},
				};
			}),
			backgroundTasksStopOneAtATime,
			/stopping one background task stopped another/,
		));

	test("for a second stop that is accepted", () =>
		fails(
			breakControl((control) => ({
				stopTask: async (id) => {
					await control.stopTask?.(id);
					return accepted;
				},
			})),
			backgroundTasksStopOneAtATime,
			/must be rejected not_found/,
		));

	test("for a Stop of the run that stops the tasks too", () =>
		fails(
			breakAbort(async (session, control) => {
				await stopEvery(session, control);
				return control.abort();
			}),
			backgroundTasksStopOneAtATime,
			/a Stop of the run stopped a background task/,
		));

	test("for a Stop that leaves open a run whose answer is over", () =>
		fails(
			breakAbort(async (session, control) => (answered(session) ? accepted : control.abort())),
			backgroundTasksStopOneAtATime,
			/timed out .* run_finished/,
		));

	test("for a Stop that ends a run whose answer is over and stops its tasks too", () =>
		fails(
			breakAbort(async (session, control) => {
				const over = answered(session);
				const result = await control.abort();
				if (over) await stopEvery(session, control);
				return result;
			}),
			backgroundTasksStopOneAtATime,
			/a Stop of a run whose answer was over stopped a background task/,
		));

	test("for a stop offered with no way to leave a task running", () =>
		fails(
			breakDriver((driver) => ({
				arrange: async (session, scenario) => scenario.kind !== "background" && driver.arrange(session, scenario),
			})),
			backgroundTasksStopOneAtATime,
			/the driver cannot arrange \{"kind":"background"\}/,
		));

	test("for tasks that never show", () =>
		fails(
			breakStream((record) => (record.event.type === "background_tasks_changed" ? [] : [record])),
			backgroundTasksStopOneAtATime,
			/timed out .* background_tasks_changed/,
		));
});
