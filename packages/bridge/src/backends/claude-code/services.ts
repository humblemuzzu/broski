/** The factory's options (what the server layer hands the adapter) and the services every part shares. */

import type { HolderSetup } from "../../adapter-kit/holder/link";
import type { ImageFitter } from "../../adapter-kit/ports";
import type { SessionId, UsageWindow } from "../../contract";
import type { ClaudeSdk } from "./ports/sdk";
import type { TerminalOptions } from "./ports/terminal";
import { type Clock, SYSTEM_CLOCK } from "./ports/time";
import { mayBypassPermissions, processUid } from "./process/bypass";
import { cliEnv } from "./process/env";
import { createClaudeSdk } from "./sdk/claude-sdk";

/** `server/claude-cli-path.ts`'s answer (D3), as a value: a missing binary is a `status()` issue, not a throw. */
export type CliLocation =
	| { readonly found: true; readonly path: string }
	| { readonly found: false; readonly reason: string };

/**
 * The bridge's MCP server as one session's Claude Code reaches it. Its token grants `broski_notify` only: Claude Code
 * asks and proposes plans with its own `AskUserQuestion` and `ExitPlanMode`.
 */
export interface BridgeMcpServer {
	readonly name: string;
	readonly url: string;
	readonly token: string;
}

/** One CLI process's hold on the server; `release` revokes its token once the process is gone. */
export interface BridgeMcpLease {
	readonly server: BridgeMcpServer;
	/** The process's conversation went on under `sessionId` (`/clear`): the token now speaks for it. */
	rebind(sessionId: SessionId): void;
	release(): void;
}

/** `token`: one the CLI a holder kept still quotes, admitted again rather than a new one issued. */
export type BridgeMcpServers = (sessionId: SessionId, token?: string) => BridgeMcpLease | undefined;

/** Claude's plan windows a hosted session's CLI reported at `at` (epoch ms), from its `rate_limit_event` (D14). */
export type PlanReadings = (windows: readonly UsageWindow[], at: number) => void;

export interface ClaudeCodeFactoryOptions {
	readonly cli: CliLocation;
	/** The bridge's login-shell environment (`platform/shell-env.ts`). */
	readonly env: Readonly<Record<string, string>>;
	/** The owner journal and the catalogue cache: `~/.broski/claude-code/` in production. */
	readonly stateDir: string;
	/** Where hosted sessions' holders live (`~/.broski/cc-hosts`) and the command that starts one (D32). */
	readonly holders: HolderSetup;
	/** `CLAUDE_AGENT_SDK_CLIENT_APP`, `broski/<version>` (D4). */
	readonly clientApp: string;
	/** The SDK package's `claudeCodeVersion`, baked in at build time (D3). */
	readonly expectedCliVersion?: string;
	readonly terminal?: TerminalOptions;
	/** Added to the end of Claude Code's own system prompt for every session the adapter starts. */
	readonly appendSystemPrompt?: string;
	/** The MCP server each session's CLI starts with; none when unset. */
	readonly mcpServer?: BridgeMcpServers;
	/** Where each plan reading goes: the server keeps them as Claude's plan meter. */
	readonly planReadings?: PlanReadings;
	readonly clock?: Clock;
	/** Otherwise `createClaudeSdk()`; tests give one bound to their temp home. */
	readonly sdk?: ClaudeSdk;
	/** Tests only: the uid the CLI runs as; otherwise the bridge's own. */
	readonly uid?: number;
	readonly fitImage?: ImageFitter;
}

export interface ClaudeCodeServices {
	readonly sdk: ClaudeSdk;
	readonly cli: CliLocation;
	/** The environment of every CLI (D4). */
	readonly cliEnv: Readonly<Record<string, string>>;
	/** The uid allows `bypassPermissions` (`process/bypass.ts`); settings may turn it off (`permissionSettings`). */
	readonly mayBypassPermissions: boolean;
	readonly stateDir: string;
	readonly holders: HolderSetup;
	readonly expectedCliVersion: string | undefined;
	readonly terminal: TerminalOptions;
	readonly appendSystemPrompt: string | undefined;
	readonly mcpServer?: BridgeMcpServers;
	readonly planReadings?: PlanReadings;
	readonly clock: Clock;
	readonly fitImage?: ImageFitter;
}

export function createClaudeCodeServices(options: ClaudeCodeFactoryOptions): ClaudeCodeServices {
	const env = cliEnv({ base: options.env, clientApp: options.clientApp });
	return {
		sdk: options.sdk ?? createClaudeSdk(),
		cli: options.cli,
		cliEnv: env,
		mayBypassPermissions: mayBypassPermissions("uid" in options ? options.uid : processUid(), env),
		stateDir: options.stateDir,
		holders: options.holders,
		expectedCliVersion: options.expectedCliVersion,
		terminal: options.terminal ?? {},
		appendSystemPrompt: options.appendSystemPrompt,
		...(options.mcpServer !== undefined && { mcpServer: options.mcpServer }),
		...(options.planReadings !== undefined && { planReadings: options.planReadings }),
		clock: options.clock ?? SYSTEM_CLOCK,
		...(options.fitImage !== undefined && { fitImage: options.fitImage }),
	};
}
