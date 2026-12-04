import type { AgyMcpLease, AgyMcpServers } from "../backends/antigravity/live/session-params";
import type { BroskiMcpIssuer } from "./bridge-mcp";

const CA_ENV = "SSL_CERT_FILE";
const SERVER_NAME = "broski";
const NOTIFY_ONLY = { ask: false, plan: false, notify: true } as const;

export interface AntigravityMcp {
	readonly env: Readonly<Record<string, string>>;
	readonly servers: AgyMcpServers;
}

/** Undefined when the listener is not bound yet, or `SSL_CERT_FILE` already names another certificate. */
export function antigravityMcp(
	issuer: BroskiMcpIssuer,
	env: Readonly<Record<string, string>>,
	log: (message: string) => void,
): AntigravityMcp | undefined {
	const endpoint = issuer.endpoint();
	if (endpoint === undefined) return undefined;
	const trusting = trustingEnv(env, endpoint.caCertPath);
	if (trusting === undefined) {
		log(`[antigravity mcp] ${CA_ENV} names ${env[CA_ENV]}, so Antigravity is not given broski_notify`);
		return undefined;
	}
	return { env: trusting, servers: (sessionId) => leaseOf(issuer.issue(sessionId, NOTIFY_ONLY)) };
}

function trustingEnv(
	env: Readonly<Record<string, string>>,
	caCertPath: string | undefined,
): Readonly<Record<string, string>> | undefined {
	if (caCertPath === undefined) return env;
	const current = env[CA_ENV];
	if (current !== undefined && current !== "" && current !== caCertPath) return undefined;
	return { ...env, [CA_ENV]: caCertPath };
}

function leaseOf(lease: ReturnType<BroskiMcpIssuer["issue"]>): AgyMcpLease | undefined {
	if (lease === undefined) return undefined;
	return {
		server: { name: SERVER_NAME, url: lease.url, token: lease.token },
		rebind: lease.rebind,
		release: lease.revoke,
	};
}
