/**
 * The bridge's MCP server as a host's CLI process holds it: one lease at a time. The server goes in the initialize
 * request, which a CLI reads at launch from `MIN_CLI_INITIALIZE_MCP` on; an older one would end the session, so it gets
 * no server, nor does a CLI whose version is not known yet, nor any launch the managed settings' `disableSideloadFlags`
 * would refuse for carrying a server of its own, nor any launch after the CLI refused one for it, until the catalogue's
 * next invalidation (D5). A CLI an earlier bridge's holder kept quotes that bridge's token, which is admitted again.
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

	/** The token the current process quotes. */
	get token(): string | undefined {
		return this.lease?.server.token;
	}

	/**
	 * The next process's server, its predecessor's lease released; undefined when this CLI cannot take one. `kept`: the
	 * token of the CLI a holder kept, which launched with the server already.
	 */
	async renew(sessionId: () => SessionId, wanted: boolean, kept?: string): Promise<BridgeMcpServer | undefined> {
		this.release();
		this.lease =
			kept === undefined ? await this.fresh(sessionId, wanted) : this.deps.services.mcpServer?.(sessionId(), kept);
		return this.lease?.server;
	}

	private async fresh(sessionId: () => SessionId, wanted: boolean): Promise<BridgeMcpLease | undefined> {
		const { services, catalogue, cwd } = this.deps;
		const issue = services.mcpServer;
		if (!wanted || issue === undefined || !services.cli.found) return undefined;
		if (!atLeastVersion(await catalogue.cliVersion(cwd), MIN_CLI_INITIALIZE_MCP)) return undefined;
		if (await catalogue.sideloadBlocked()) return undefined;
		return issue(sessionId());
	}

	rebind(sessionId: SessionId): void {
		this.lease?.rebind(sessionId);
	}

	release(): void {
		this.lease?.release();
		this.lease = undefined;
	}
}
