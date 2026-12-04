/**
 * The bridge's MCP server as a host's CLI process holds it: one lease at a time. The server goes in the initialize
 * request, which a CLI reads at launch from `MIN_CLI_INITIALIZE_MCP` on; an older one would end the session, so it gets
 * no server, nor does a CLI whose version is not known yet, nor any launch the managed settings' `disableSideloadFlags`
 * would refuse for carrying a server of its own, nor the launch made again after the CLI refused one for it (D5).
 */

import type { SessionId } from "../../../contract";
import type { CatalogueAccess } from "../ports/catalogue";
import { atLeastVersion, MIN_CLI_INITIALIZE_MCP } from "../process/version-check";
import type { BridgeMcpLease, BridgeMcpServer, ClaudeCodeServices } from "../services";

export interface McpHoldDeps {
	readonly services: ClaudeCodeServices;
	readonly catalogue: CatalogueAccess;
	readonly cwd: string;
}

export class McpHold {
	private lease: BridgeMcpLease | undefined;

	constructor(private readonly deps: McpHoldDeps) {}

	/** The current process was launched with the server. */
	get held(): boolean {
		return this.lease !== undefined;
	}

	/** The next process's server, its predecessor's lease released; undefined when this CLI cannot take one. */
	async renew(sessionId: () => SessionId, wanted: boolean): Promise<BridgeMcpServer | undefined> {
		this.release();
		const { services, catalogue, cwd } = this.deps;
		const issue = services.mcpServer;
		if (!wanted || issue === undefined || !services.cli.found) return undefined;
		if (!atLeastVersion(await catalogue.cliVersion(cwd), MIN_CLI_INITIALIZE_MCP)) return undefined;
		if (await catalogue.sideloadBlocked()) return undefined;
		this.lease = issue(sessionId());
		return this.lease?.server;
	}

	rebind(sessionId: SessionId): void {
		this.lease?.rebind(sessionId);
	}

	release(): void {
		this.lease?.release();
		this.lease = undefined;
	}
}
