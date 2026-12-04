/** How the bridge starts its stdio MCP relay (`stdio-relay.ts`): kept apart so the entry points import nothing more. */

export const MCP_RELAY_SUBCOMMAND = "__mcp-relay";
export const RELAY_URL_ENV = "BROSKI_MCP_URL";
export const RELAY_TOKEN_ENV = "BROSKI_MCP_TOKEN";
/** The listener's certificate, the only one the relay trusts; absent when the listener speaks plain HTTP. */
export const RELAY_CA_ENV = "BROSKI_MCP_CA";
