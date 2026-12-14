/** The `Options` of every host (D5), with the CLI's env (D4) and the user's executable (D3). */

import type { CanUseTool, EffortLevel, OnElicitation, Options, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { rejected } from "../../../adapter-kit/rejections";
import type { Rejected } from "../../../contract";
import type { BridgeMcpServer, ClaudeCodeServices } from "../services";
import { RESUME_INTERRUPTED_TURN_ENV } from "./env";

export interface HostOptionsInput {
	readonly services: ClaudeCodeServices;
	readonly cwd: string;
	readonly start: { readonly sessionId: string } | { readonly resume: string };
	readonly permissionMode: PermissionMode;
	/** The settings and the uid leave `bypassPermissions` on (`permissionSettings`, D13). */
	readonly allowBypass: boolean;
	readonly model?: string;
	readonly effort?: EffortLevel;
	readonly canUseTool: CanUseTool;
	readonly onElicitation: OnElicitation;
	readonly mcpServer?: BridgeMcpServer;
	/** The CLI re-runs the turn its holder's death interrupted (`RESUME_INTERRUPTED_TURN_ENV`, D32). */
	readonly interruptedTurn?: boolean;
}

/**
 * The server sent in the initialize request, so its token stays off the command line; always loaded, so tool search
 * never defers it; and its one tool allowed without a permission ask, by a flag-settings rule: a bare `allowedTools`
 * name does the same but makes the SDK warn, at every launch, that it shadows `canUseTool` for that tool.
 * `settingsDelivery: "argv"` keeps the non-secret rule compatible with CLI 2.1.326 and with adopting live holders
 * launched without `--initialize-fields=settings`, while avoiding the SDK's unset-delivery deprecation warning.
 */
function mcpOptions(
	server: BridgeMcpServer,
): Pick<Options, "mcpServers" | "mcpServersDelivery" | "settings" | "settingsDelivery"> {
	return {
		mcpServers: {
			[server.name]: {
				type: "http",
				url: server.url,
				headers: { authorization: `Bearer ${server.token}` },
				alwaysLoad: true,
			},
		},
		mcpServersDelivery: "initialize",
		settings: { permissions: { allow: [`mcp__${server.name}__broski_notify`] } },
		settingsDelivery: "argv",
	};
}

/**
 * `backend_error` when `services.cli` found no binary. `askWhenAutoModeCannotCheck`: every `canUseTool` ask waits for a
 * person on the phone and is never answered for them, so a call auto mode cannot check is asked instead of refused.
 */
export function hostOptions(input: HostOptionsInput): Options | Rejected {
	const { services } = input;
	if (!services.cli.found) return rejected("backend_error", `Claude Code is not available: ${services.cli.reason}`);
	return {
		cwd: input.cwd,
		env: { ...services.cliEnv, ...(input.interruptedTurn === true && RESUME_INTERRUPTED_TURN_ENV) },
		pathToClaudeCodeExecutable: services.cli.path,
		permissionMode: input.permissionMode,
		...(input.allowBypass && { allowDangerouslySkipPermissions: true }),
		includePartialMessages: true,
		forwardSubagentText: true,
		agentProgressSummaries: true,
		systemPrompt: {
			type: "preset",
			preset: "claude_code",
			...(services.appendSystemPrompt !== undefined && { append: services.appendSystemPrompt }),
		},
		canUseTool: input.canUseTool,
		onElicitation: input.onElicitation,
		perTaskStopAffordance: true,
		askWhenAutoModeCannotCheck: true,
		...("sessionId" in input.start ? { sessionId: input.start.sessionId } : { resume: input.start.resume }),
		...(input.model !== undefined && { model: input.model }),
		...(input.effort !== undefined && { effort: input.effort }),
		...(input.mcpServer !== undefined && mcpOptions(input.mcpServer)),
	};
}
