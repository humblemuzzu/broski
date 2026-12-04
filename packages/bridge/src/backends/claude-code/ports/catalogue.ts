/** The catalogue: models, commands, modes and status, from `initialize` answers (D7). */

import type { SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import type {
	BackendStatus,
	CommandsListResult,
	ModelId,
	ModelListOptions,
	ModelSummary,
	ModelsListResult,
	ModesListResult,
	Rejected,
} from "../../../contract";

export interface CatalogueAccess {
	/** A host's answer, else the cache (memory, then `<stateDir>/catalog.json`, 24 h), else a probe. */
	initialize(cwd: string): Promise<SDKControlInitializeResponse | Rejected>;
	/**
	 * A host's own `initialize` answer refreshes its cwd's cache and becomes the newest answer. `mcpSent`: its launch
	 * carried the bridge's MCP server, which only `mcp_servers_applied: true` says the CLI took (D5).
	 */
	observe(cwd: string, init: SDKControlInitializeResponse, mcpSent: boolean): void;
	/** Drops one cwd's cache, or all, and the settings read; emits `catalog_invalidated`. */
	invalidate(cwd?: string): void;
	/**
	 * The managed settings set `disableSideloadFlags`, which refuses a launch carrying the bridge's MCP server (D5), or
	 * the CLI refused such a launch since the last invalidation.
	 */
	sideloadBlocked(): Promise<boolean>;
	/** The CLI refused a launch for the bridge's MCP server: later launches go without it until an invalidation. */
	sideloadRefused(): void;
	models(cwd: string | undefined, options?: ModelListOptions): Promise<ModelsListResult>;
	commands(cwd: string | undefined): Promise<CommandsListResult>;
	modes(cwd: string | undefined): Promise<ModesListResult>;
	/** Undefined for a model the list does not offer, which `setModel` refuses `not_found`. */
	model(cwd: string, modelId: ModelId): Promise<ModelSummary | Rejected | undefined>;
	/** The listed id a wire model (`init.model`) resolves from, through `ModelInfo.resolvedModel` (D12). */
	listedModelId(cwd: string, wireModel: string): Promise<ModelId | undefined>;
	/** The CLI's own `claude_code_version`: the newest answer's, else `cwd`'s; undefined when none is known. */
	cliVersion(cwd: string): Promise<string | undefined>;
	/** Never fails (contract `status()`). */
	status(): Promise<BackendStatus>;
	/** Ends a probe in flight, its CLI closed before this resolves, and starts none after. */
	dispose(): Promise<void>;
}
