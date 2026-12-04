/**
 * `broski_notify` for Antigravity: a stdio MCP server, the bridge's own relay (`mcp/stdio-relay.ts`), which agy starts
 * for a session it is given in `session/new` or `session/load`. ACP requires every agent to take stdio servers, and
 * agy's environment is left as the bridge's: agy is Go, whose `SSL_CERT_FILE` would replace the user's trust store for
 * every request agy and its commands make. The relay alone trusts the listener's certificate.
 */

import type { AgyMcpLease, AgyMcpServers } from "../backends/antigravity/live/session-params";
import { isCompiledBinary } from "../compiled-binary";
import { MCP_RELAY_SUBCOMMAND, RELAY_CA_ENV, RELAY_TOKEN_ENV, RELAY_URL_ENV } from "../mcp/relay-names";
import type { BroskiMcpIssuer, McpLease } from "./bridge-mcp";

const SERVER_NAME = "broski";
const NOTIFY_ONLY = { ask: false, plan: false, notify: true } as const;

type RelayCommand = readonly [executable: string, ...args: string[]];

/** The bridge started again as the relay: the compiled binary, or from source the entry this bridge started from. */
export function relayCommand(): RelayCommand {
	return isCompiledBinary()
		? [process.execPath, MCP_RELAY_SUBCOMMAND]
		: [process.execPath, Bun.main, MCP_RELAY_SUBCOMMAND];
}

/** Each session's lease: none before the listener is bound or when the config offers no `broski_notify`. */
export function antigravityMcp(issuer: BroskiMcpIssuer, command: RelayCommand = relayCommand()): AgyMcpServers {
	return (sessionId) => {
		const lease = issuer.issue(sessionId, NOTIFY_ONLY);
		return lease === undefined ? undefined : leaseOf(lease, command);
	};
}

function leaseOf(lease: McpLease, [command, ...args]: RelayCommand): AgyMcpLease {
	const env = [
		{ name: RELAY_URL_ENV, value: lease.url },
		{ name: RELAY_TOKEN_ENV, value: lease.token },
		...(lease.caCertPath === undefined ? [] : [{ name: RELAY_CA_ENV, value: lease.caCertPath }]),
	];
	return {
		server: { name: SERVER_NAME, command, args, env },
		rebind: lease.rebind,
		release: lease.revoke,
	};
}
