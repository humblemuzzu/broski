import { describe, test } from "bun:test";
import type { OpenSession, SessionControl } from "../contract/backend";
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
			breakSessions((session) => {
				const control = session.control;
				if (!control) return session;
				return {
					...session,
					control: {
						...control,
						abort: async () => {
							await stopEvery(session, control);
							return control.abort();
						},
					},
				};
			}),
			backgroundTasksStopOneAtATime,
			/a Stop of the run stopped a background task/,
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
