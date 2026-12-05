/**
 * Claude Code in the bridge: the adapter registered with the core, the terminal hook's receiver
 * served while `claudeCode.terminalAsks` is on, so a terminal `claude`'s permission prompt reaches the phone, and
 * Claude's plan meter, which the adapter's hosted sessions feed with every rate-limit reading their CLI reports.
 */

import type { BackendFactory, SessionRef } from "../contract";
import { claudePlan } from "../usage/claude-plan";
import type { PlanSource } from "../usage/plan-source";
import type { BroskiMcpIssuer } from "./bridge-mcp";
import { createTerminalHookReceiver, type TerminalHookReceiver } from "./cc-terminal-hook";
import type { ClaudeCliPath } from "./claude-cli-path";
import { claudeCodeBackend } from "./claude-code-backend";
import type { ContractSeam } from "./contract-seam";

export interface ClaudeCodeSettings {
	readonly terminalAsks: boolean;
}

export interface ClaudeCodeWiring {
	/** Our `PermissionRequest` hook is installed (else removed). */
	readonly terminalAsks: boolean;
	/** Where the hook's token is kept across starts while the hook is installed (`hookTokenFile()`). */
	readonly hookTokenFile: string;
	readonly backend: BackendFactory;
	readonly receiver: TerminalHookReceiver | undefined;
	/** Claude's plan usage, as the hosted sessions reported it (`usage/claude-plan.ts`). */
	readonly plan: PlanSource;
	/** The core's `hold`/`release`, reached once the seam exists (it is built after the HTTP wiring). */
	connect(seam: Pick<ContractSeam, "hold" | "release">): void;
}

export interface ClaudeCodeWiringDeps {
	readonly settings: ClaudeCodeSettings;
	readonly cli: () => ClaudeCliPath;
	readonly version: string;
	readonly log: (message: string) => void;
	readonly appendSystemPrompt?: string;
	/** The bridge's MCP server, for `broski_notify`; none when `bridgeTools.notify` is off. */
	readonly mcp?: BroskiMcpIssuer;
	/** Where Claude's plan readings are kept across restarts: `~/.broski/usage/claude.json`. */
	readonly planFile: string;
	readonly hookTokenFile: string;
	readonly stateDir: string;
	readonly holdersRoot: string;
}

const NOT_YET = {
	status: "rejected",
	rejection: { code: "closed", message: "the bridge core is not up yet" },
} as const;

export function createClaudeCodeWiring(deps: ClaudeCodeWiringDeps): ClaudeCodeWiring {
	const { terminalAsks } = deps.settings;
	let seam: Pick<ContractSeam, "hold" | "release"> | undefined;
	const plan = claudePlan(deps.planFile, deps.log);
	const receiver = terminalAsks
		? createTerminalHookReceiver({
				hold: async (ref: SessionRef) => (seam ? seam.hold(ref) : NOT_YET),
				release: (ref: SessionRef) => seam?.release(ref),
				log: deps.log,
			})
		: undefined;
	return {
		terminalAsks,
		hookTokenFile: deps.hookTokenFile,
		backend: claudeCodeBackend({
			cli: deps.cli,
			version: deps.version,
			stateDir: deps.stateDir,
			holdersRoot: deps.holdersRoot,
			hookAsks: receiver?.setHandler,
			log: deps.log,
			planReadings: plan.note,
			...(deps.mcp !== undefined && { mcp: deps.mcp }),
			...(deps.appendSystemPrompt !== undefined && { appendSystemPrompt: deps.appendSystemPrompt }),
		}),
		receiver,
		plan: plan.source,
		connect: (next) => {
			seam = next;
		},
	};
}
