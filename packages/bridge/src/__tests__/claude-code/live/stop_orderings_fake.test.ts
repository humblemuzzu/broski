/**
 * A Stop that lands as a background agent finishes and as the turn ends (adapter README D8, D9): after the person's
 * Stop, the interrupt's receipt, the agent's `task_notification`, `idle` and the turn's `result` reach the host in
 * every order. The turn's result is the interrupted one when the receipt came first, else the turn had ended on its
 * own; an interrupted turn was waiting on an ask, which the CLI cancels with its receipt.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { CLAUDE_CODE_MAPPING } from "../../../backends/claude-code/mapping";
import type { RunOutcome } from "../../../contract";
import { FakeQuery } from "../helpers/fake-query";
import { flush, promptOf, tempProject } from "./helpers/fake-host";
import { assistant, frame, idle, init, result, running } from "./helpers/frames";
import { humanDesk } from "./helpers/human-desk";
import { fakeRig } from "./helpers/rig";
import { standInMapping } from "./helpers/stand-ins";

const ARRIVALS = ["receipt", "notification", "idle", "result"] as const;
type Arrival = (typeof ARRIVALS)[number];

const AGENT = { task_id: "a5b46da9bb087e93b", tool_use_id: "toolu_agent", description: "Survey the repo" };

const backgroundTasks = (tasks: object[]) => frame({ type: "system", subtype: "background_tasks_changed", tasks });
const agentStarted = () =>
	frame({ type: "system", subtype: "task_started", task_type: "local_agent", is_backgrounded: true, ...AGENT });
const agentListed = () => backgroundTasks([{ ...AGENT, task_type: "local_agent", subagent_type: "general-purpose" }]);
const agentEnded = () => [
	frame({
		type: "system",
		subtype: "task_notification",
		...AGENT,
		status: "completed",
		output_file: "",
		summary: "Done.",
	}),
	backgroundTasks([]),
];
const interruptedTurn = () =>
	result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming" });

function orderings(items: readonly Arrival[]): Arrival[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((item, at) =>
		orderings([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [item, ...rest]),
	);
}

/** Completed only when the turn ended on its own and the CLI went `idle` before the Stop's receipt: the run was over. */
function expectedOutcome(order: readonly Arrival[]): RunOutcome {
	const before = (a: Arrival, b: Arrival) => order.indexOf(a) < order.indexOf(b);
	return { kind: before("result", "idle") && before("idle", "receipt") ? "completed" : "aborted" };
}

const projects: { remove: () => void }[] = [];
afterEach(() => {
	for (const project of projects.splice(0)) project.remove();
});

async function stopping() {
	const receipt = Promise.withResolvers<void>();
	const query = new FakeQuery({
		interrupt: async () => {
			await receipt.promise;
			return { still_queued: [], cancelled: [] };
		},
	});
	const desk = humanDesk();
	const mapping = Object.assign(standInMapping(), CLAUDE_CODE_MAPPING);
	const rig = fakeRig([query, new FakeQuery()], { createDesk: desk.factory, mapping });
	const project = tempProject();
	projects.push(project);
	const live = await rig.openNew(project.dir);
	await live.control.prompt(promptOf("Survey in the background, then talk."));
	query.push(running(), init(), assistant(), agentStarted(), agentListed());
	await flush();
	return { rig, query, live, desk, receipt };
}

describe("a Stop as a background agent finishes and the turn ends", () => {
	for (const order of orderings(ARRIVALS)) {
		test(order.join(" → "), async () => {
			const { rig, query, live, desk, receipt } = await stopping();
			const runId = live.reduced().run?.runId;
			if (runId === undefined) throw new Error("the prompt started no run");
			const interrupted = order.indexOf("receipt") < order.indexOf("result");
			const cancel = new AbortController();
			const asked = { signal: cancel.signal, toolUseID: "t1", requestId: "r1" };
			if (interrupted) void rig.sdk.started[0]?.options?.canUseTool?.("Bash", { command: "ls" }, asked);
			await flush();
			const stop = live.control.abort();
			await flush();
			expect(desk.pending()).toHaveLength(interrupted ? 1 : 0);
			for (const arrival of order) {
				if (arrival === "receipt") {
					cancel.abort();
					receipt.resolve();
					expect(await stop).toEqual({ status: "accepted" });
				}
				if (arrival === "notification") query.push(...agentEnded());
				if (arrival === "idle") query.push(idle());
				if (arrival === "result") query.push(interrupted ? interruptedTurn() : result());
				await flush();
			}
			const finished = live.events().filter((event) => event.type === "run_finished");
			expect(finished).toEqual([{ type: "run_finished", runId, outcome: expectedOutcome(order) }]);
			expect(live.events().filter((event) => event.type === "run_started")).toHaveLength(1);
			expect(live.reduced().run).toBeUndefined();
			expect(live.reduced().backgroundTasks).toEqual([]);
			const ends = live.events().flatMap((event) => (event.type === "activity" ? [event.activity] : []));
			expect(ends).toMatchObject([{ kind: "agent", status: "completed" }]);
			const resolved = live.events().flatMap((event) => (event.type === "interaction_resolved" ? [event.reason] : []));
			expect(resolved).toEqual(interrupted ? ["withdrawn"] : []);
			live.assertSettled();
			await rig.dispose();
		});
	}
});
