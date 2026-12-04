/**
 * What each `query()` of a host is started with, and who runs its CLI (D1, D32): the host options (D5) over the
 * session's state now, plus what is read at every start; a new holder, or the CLI an earlier bridge's holder kept. A
 * process started again resumes a session the CLI wrote, even when no `init` was seen before it ended.
 */

import type {
	EffortLevel,
	Options,
	PermissionMode,
	SDKControlInitializeResponse,
} from "@anthropic-ai/claude-agent-sdk";
import { isRejected } from "../../../adapter-kit/rejections";
import type { Rejected, SessionId, SessionSnapshot } from "../../../contract";
import type { HeldSettings } from "../holder/records";
import { DEFAULT_PERMISSION_MODE, isPermissionMode, PERMISSIONS_AXIS, permissionSettings } from "../permission-modes";
import type { AskDesk } from "../ports/asks";
import type { LiveDeps } from "../ports/deps";
import { hostOptions } from "../process/options";
import type { BridgeMcpServer, ClaudeCodeServices } from "../services";
import { HeldProcess } from "./held-process";
import { adopted, type Held, launching } from "./holder-starts";
import type { HostStart } from "./host-types";
import { McpHold } from "./mcp-hold";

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
	/** The first process after a holder died mid-turn: the CLI re-runs that turn (D32). */
	readonly interruptedTurn: boolean;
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
		interruptedTurn: input.interruptedTurn,
	});
}

function settingsOf(options: Options): HeldSettings {
	const { permissionMode, model, effort } = options;
	return {
		...(permissionMode !== undefined && { permissionMode }),
		...(model !== undefined && { model }),
		...(effort !== undefined && { effort }),
	};
}

/** What of the host its launches read. */
export interface LaunchingHost {
	readonly deps: LiveDeps;
	readonly cwd: string;
	readonly sessionId: SessionId;
	readonly desk: AskDesk;
	readonly explicitModel: string | undefined;
	snapshot(): SessionSnapshot;
}

export class HostLaunches {
	readonly mcp: McpHold;
	private persisted: boolean;
	/** Processes that started (answered `initialize`); a refused start wrote nothing. */
	private launched = 0;
	/** The CLI an earlier bridge's holder kept, which the first process joins. */
	private adoption: Held | undefined;
	private interruptedTurn: boolean;
	/** What the latest launch set the CLI to, which its holder keeps track of from there. */
	private launchedWith: HeldSettings = {};

	constructor(
		private readonly host: LaunchingHost,
		start: HostStart,
	) {
		this.persisted = start.resume;
		this.adoption = start.held;
		this.interruptedTurn = start.interruptedTurn === true;
		this.mcp = new McpHold({ services: host.deps.services, catalogue: host.deps.catalogue, cwd: host.cwd });
	}

	markPersisted(): void {
		this.persisted = true;
	}

	/** The conversation goes on under `sessionId`, which counts as not written until the CLI's next `init`. */
	renamed(sessionId: SessionId): void {
		this.persisted = false;
		this.mcp.rebind(sessionId);
	}

	initialized(init: SDKControlInitializeResponse): void {
		this.launched += 1;
		this.host.deps.catalogue.observe(this.host.cwd, init, this.mcp.held);
	}

	async options(bridgeMcp: boolean): Promise<Options | Rejected> {
		const { host } = this;
		const resume = this.persisted || (this.launched > 0 && (await this.onDisk()));
		const mcpServer = await this.mcp.renew(() => host.sessionId, bridgeMcp, this.adoption?.hello.mcpToken);
		const interruptedTurn = this.interruptedTurn;
		this.interruptedTurn = false;
		const options = await launchOptions({
			services: host.deps.services,
			cwd: host.cwd,
			sessionId: host.sessionId,
			resume,
			snapshot: host.snapshot(),
			explicitModel: host.explicitModel,
			desk: host.desk,
			mcpServer,
			interruptedTurn,
		});
		if (!isRejected(options)) this.launchedWith = settingsOf(options);
		return options;
	}

	/** The first process of a host taken over joins the CLI its holder kept; every other is a new holder's. */
	held(): { readonly process: HeldProcess; readonly adopted: boolean } {
		const adoption = this.adoption;
		this.adoption = undefined;
		if (adoption) return { process: new HeldProcess(adopted(adoption)), adopted: true };
		const { host } = this;
		const session = () => ({
			sessionId: host.sessionId,
			cwd: host.cwd,
			mcpToken: this.mcp.token,
			settings: this.launchedWith,
		});
		return { process: new HeldProcess(launching(host.deps.services.holders, session)), adopted: false };
	}

	private async onDisk(): Promise<boolean> {
		try {
			return !isRejected(await this.host.deps.store.locate(this.host.sessionId));
		} catch {
			return false;
		}
	}
}
