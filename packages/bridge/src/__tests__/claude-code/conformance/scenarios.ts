/**
 * Each conformance `Scenario` as the model's side of the run, as the spike tests show the real CLI: Write in `default` mode asks
 * `tool_permission`; AskUserQuestion asks `questions`; plan mode's Write-then-ExitPlanMode asks `plan_approval`; the
 * elicitation server's tools ask `form` and `confirm`; an Agent call shows a child session; a Bash call with
 * `run_in_background` leaves its shell listed in the background until it is stopped, and so does a background Agent
 * call its agent, which also keeps the CLI from `idle` (adapter README D8).
 */

import type { InteractionKind } from "../../../contract";
import type { Feature, Scenario } from "../../../contract/testing/conformance-types";
import type { ScriptedRequest, ScriptedRoute, ScriptedTurn } from "../../helpers/scripted-anthropic-server";
import { sideKind } from "../../helpers/scripted-anthropic-side";
import { planPathIn } from "../spike/rig/plan-script";
import { type ElicitTool, elicitToolName } from "./elicit-server";
import type { ScriptStep } from "./session-router";

export interface ScenarioContext {
	readonly cwd: string;
	/** Settles at the session's next `release`. */
	readonly gate: () => Promise<void>;
	/** The listed model id a request ran with, for `echo_model`. */
	readonly echo: (request: ScriptedRequest) => string;
}

const ANSWER: ScriptedTurn = { text: ["Done."] };

/** The steps of `scenario`, or undefined when this driver cannot produce it. */
export function scenarioSteps(scenario: Scenario, context: ScenarioContext): ScriptStep[] | undefined {
	switch (scenario.kind) {
		case "reply":
			return [{ text: ["Hello ", "from ", "the ", "script."] }];
		case "tool":
			return [readReadme(context), { text: ["The README names the magic word."] }];
		case "hold":
			return [{ text: ["Held answer."], gate: context.gate() }];
		case "background":
			return [
				{ toolCalls: [napInTheBackground("first"), watchInTheBackground] },
				{ text: ["Both are running."], gate: context.gate() },
			];
		case "interaction":
			return interactionSteps(scenario.interaction);
		case "feature":
			return featureSteps(scenario.feature);
		case "echo_model": {
			const held = context.gate();
			return [
				(request) => ({ ...readReadme(context), text: [context.echo(request)] }),
				(request) => ({ text: [context.echo(request)], gate: held }),
			];
		}
	}
}

/** A shell the CLI runs in the background (`run_in_background`), listed until it is stopped. */
function napInTheBackground(name: string) {
	return { name: "Bash", args: { command: "sleep 60", description: `Nap ${name}`, run_in_background: true } };
}

const WATCH_PROMPT = "Watch the build until you are stopped.";

const watchInTheBackground = {
	name: "Agent",
	args: {
		description: "Watch the build",
		prompt: WATCH_PROMPT,
		subagent_type: "general-purpose",
		run_in_background: true,
	},
};

/** The background agent's requests, answered for a minute: longer than any rule, so the agent runs until stopped. */
export const BACKGROUND_AGENT_ROUTE: ScriptedRoute = {
	name: "background agent",
	when: (request) => sideKind(request.body) === "subagent" && JSON.stringify(request.body).includes(WATCH_PROMPT),
	turns: () => ({ text: Array.from({ length: 600 }, (_, i) => `w${i} `), delayMs: 100 }),
};

function readReadme(context: ScenarioContext): ScriptedTurn {
	return { toolCalls: [{ name: "Read", args: { file_path: `${context.cwd}/README.md` } }] };
}

function interactionSteps(kind: InteractionKind): ScriptStep[] | undefined {
	switch (kind) {
		case "tool_permission":
			return [{ toolCalls: [{ name: "Write", args: { file_path: "conformance.txt", content: "hi\n" } }] }, ANSWER];
		case "questions":
			return [{ toolCalls: [{ name: "AskUserQuestion", args: { questions: [QUESTION] } }] }, ANSWER];
		case "plan_approval":
			return [writePlan, { toolCalls: [{ name: "ExitPlanMode", args: {} }] }, ANSWER];
		case "form":
			return elicit("ask_form");
		case "confirm":
			return elicit("ask_confirm");
		case "choice":
		case "text":
			return undefined;
	}
}

const QUESTION = {
	question: "Which color?",
	header: "Color",
	multiSelect: false,
	options: [
		{ label: "Red", description: "warm" },
		{ label: "Blue", description: "cool" },
	],
};

/** The plan file the plan-mode reminder names (the CLI reads the plan from it, `spike/plan_mode.test.ts`). */
function writePlan(request: ScriptedRequest): ScriptedTurn {
	const path = planPathIn(request.body) ?? "plan.md";
	return { toolCalls: [{ name: "Write", args: { file_path: path, content: "# Plan\n\n1. Do it.\n" } }] };
}

function elicit(tool: ElicitTool): ScriptStep[] {
	return [{ toolCalls: [{ name: elicitToolName(tool), args: {} }] }, ANSWER];
}

function featureSteps(feature: Feature): ScriptStep[] | undefined {
	switch (feature) {
		case "thinking":
			return [{ thinking: ["Let ", "me ", "think."], text: ["Thought it through."] }];
		case "usage":
			return [{ text: ["Counted."] }];
		case "children":
			return [{ toolCalls: [{ name: "Agent", args: AGENT_CALL }] }, { text: ["The subagent finished."] }];
		case "plan_proposal":
			return undefined;
	}
}

const AGENT_CALL = {
	description: "Find the word",
	prompt: "Read README.md",
	subagent_type: "general-purpose",
	run_in_background: false,
};
