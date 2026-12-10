/**
 * `canUseTool` as `tool_permission` (D15): plain allow/deny once always, one option per suggested grant, deny-and-stop.
 * A call auto mode's safety check did not run for (`autoModeUnchecked`) offers no grant: an allow covers that call only.
 */

import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import {
	type InteractionOrigin,
	MAX_NAME_CHARS,
	MAX_TEXT_CHARS,
	type ToolPermissionReply,
	type ToolPermissionRequest,
} from "../../../contract";
import { clip, nameOr } from "../bounds";
import { toolCallId } from "../ids";
import { boundedJson } from "../json";
import { toolTitle } from "../mapping/tool-titles";
import { phoneText } from "../phone-text";
import { humanDenial } from "./denial";
import { DENY_ONCE, type OptionEffect, permissionChoices } from "./permission-options";
import { permissionPreviews } from "./permission-previews";
import { reportAskProblem } from "./problems";
import type { ToolAsk } from "./tool-ask";

export type PermissionAskOptions = Parameters<CanUseTool>[2];

const UNCHECKED = "Auto mode's safety check did not run for this call. An allow covers this call only.";

export interface PermissionAsk {
	readonly toolName: string;
	readonly input: Record<string, unknown>;
	readonly options: PermissionAskOptions;
}

export function permissionAsk(ask: PermissionAsk): ToolAsk {
	const { toolName, input, options } = ask;
	const unchecked = options.autoModeUnchecked === true;
	const choices = permissionChoices(
		unchecked ? [] : (options.suggestions ?? []),
		unchecked || options.suppressAlwaysAllowRule === true,
	);
	const reason = reasonOf(options.decisionReason, unchecked);
	const request: ToolPermissionRequest = {
		kind: "tool_permission",
		input: boundedJson(input),
		inputEditable: false,
		...(reason !== undefined && reason !== "" && { reason }),
		previews: permissionPreviews(toolName, input, options.blockedPath),
		options: choices.options,
		grants: [],
		...((options.defaultToNo === true || unchecked) && { defaultOptionId: DENY_ONCE }),
		deliberate: unchecked || requiresUserInteraction(options),
	};
	const description = options.description === undefined ? "" : phoneText(options.description, MAX_TEXT_CHARS).trim();
	return {
		title: nameOr(phoneText(options.title ?? "", MAX_NAME_CHARS), fallbackTitle(ask)),
		...(description !== "" && { body: description }),
		request,
		decide: (reply) => (reply.kind === "tool_permission" ? permitted(choices.effects, input, reply) : undefined),
	};
}

/** The ask when nothing richer could be built: plain allow once, deny once, deny and stop, and no input shown. */
export function minimalPermissionAsk(toolName: string, input: Record<string, unknown>): ToolAsk {
	const { options, effects } = permissionChoices([], true);
	return {
		title: `Allow ${phoneText(toolName, MAX_NAME_CHARS - 8)}?`,
		request: { kind: "tool_permission", inputEditable: false, previews: [], options, grants: [], deliberate: true },
		decide: (reply) => (reply.kind === "tool_permission" ? permitted(effects, input, reply) : undefined),
	};
}

export function permissionOrigin(ask: PermissionAsk): InteractionOrigin {
	const id = toolCallId(ask.options.toolUseID);
	return { ...(id !== undefined && { toolCallId: id }), toolName: phoneText(ask.toolName, MAX_NAME_CHARS) };
}

/** The CLI sets it when a one-tap answer must not be offered; the declared options omit it, the runtime passes it. */
export function requiresUserInteraction(options: PermissionAskOptions): boolean {
	return "requiresUserInteraction" in options && options.requiresUserInteraction === true;
}

/** The CLI's reason, then, for a call auto mode could not check, what an allow does. */
function reasonOf(decisionReason: string | undefined, unchecked: boolean): string | undefined {
	const parts = [decisionReason ?? "", unchecked ? UNCHECKED : ""].filter((part) => part.trim() !== "");
	return parts.length === 0 ? undefined : phoneText(parts.join("\n"), MAX_TEXT_CHARS);
}

/** The mapping's one-line title for the call when the CLI worded none; its failure costs the title only. */
function fallbackTitle(ask: PermissionAsk): string {
	try {
		const title = toolTitle(ask.toolName, ask.input);
		if (title !== undefined) return phoneText(title, MAX_NAME_CHARS);
	} catch (error) {
		reportAskProblem("tool title", error);
	}
	return `Allow ${displayName(ask)}?`;
}

function displayName(ask: PermissionAsk): string {
	return clip(phoneText(ask.options.displayName ?? ask.toolName, MAX_NAME_CHARS), MAX_NAME_CHARS - 8);
}

function permitted(
	effects: ReadonlyMap<string, OptionEffect>,
	input: Record<string, unknown>,
	reply: ToolPermissionReply,
): PermissionResult | undefined {
	const chosen = effects.get(reply.optionId);
	if (!chosen) return undefined;
	if (chosen.effect === "deny") {
		return {
			behavior: "deny",
			message: humanDenial(reply.message),
			...(chosen.stopsRun && { interrupt: true }),
		};
	}
	return {
		behavior: "allow",
		updatedInput: input,
		...(chosen.updates.length > 0 && { updatedPermissions: [...chosen.updates] }),
		...(chosen.persistent && { decisionClassification: "user_permanent" }),
	};
}
