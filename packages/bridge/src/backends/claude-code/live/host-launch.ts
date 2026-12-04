/**
 * What a host's `query()` is started with: the host options (D5) over the session's state now, plus what is read at
 * every start.
 */

import type { EffortLevel, Options, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { Rejected, SessionId, SessionSnapshot } from "../../../contract";
import { DEFAULT_PERMISSION_MODE, isPermissionMode, PERMISSIONS_AXIS, permissionSettings } from "../permission-modes";
import type { AskDesk } from "../ports/asks";
import { hostOptions } from "../process/options";
import type { BridgeMcpServer, ClaudeCodeServices } from "../services";

export interface LaunchInput {
	readonly services: ClaudeCodeServices;
	readonly cwd: string;
	readonly sessionId: SessionId;
	/** The session is on disk: resume it rather than create it. */
	readonly resume: boolean;
	readonly snapshot: SessionSnapshot;
	readonly explicitModel: string | undefined;
	readonly desk: AskDesk;
	readonly mcpServer: BridgeMcpServer | undefined;
}

function effortOf(value: string | undefined): EffortLevel | undefined {
	switch (value) {
		case "low":
		case "medium":
		case "high":
		case "xhigh":
		case "max":
			return value;
		default:
			return undefined;
	}
}

function modeOf(snapshot: SessionSnapshot): PermissionMode {
	const value = snapshot.modes.find((mode) => mode.axis === PERMISSIONS_AXIS)?.value;
	return value !== undefined && isPermissionMode(value) ? value : DEFAULT_PERMISSION_MODE;
}

export async function launchOptions(input: LaunchInput): Promise<Options | Rejected> {
	const { services, desk } = input;
	const effort = effortOf(input.snapshot.thinking);
	const { mcpServer } = input;
	const permissions = await permissionSettings(services.sdk, input.cwd, services.mayBypassPermissions);
	return hostOptions({
		services,
		cwd: input.cwd,
		start: input.resume ? { resume: input.sessionId } : { sessionId: input.sessionId },
		permissionMode: modeOf(input.snapshot),
		allowBypass: !permissions.disabled.has("bypassPermissions"),
		canUseTool: desk.canUseTool,
		onElicitation: desk.onElicitation,
		...(input.explicitModel !== undefined && { model: input.explicitModel }),
		...(effort !== undefined && { effort }),
		...(mcpServer !== undefined && { mcpServer }),
	});
}
