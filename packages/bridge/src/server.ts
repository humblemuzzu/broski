import type { AuthTokenState } from "./auth-token";
import type { BackendId } from "./contract";
import { toErrorMessage } from "./http-utils";
import type { TeardownResult } from "./lifecycle/teardown";
import type { BridgeLogger } from "./logging/logger";
import type { BridgeMcp } from "./server/bridge-mcp";
import { hookTokenFor, setClaudeCodeTerminalHook } from "./server/claude-code-hooks";
import type { ClaudeCodeWiring } from "./server/claude-code-wiring";
import { type Connections, createConnections } from "./server/connections";
import { type ContractOptions, createContractSeam } from "./server/contract-seam";
import { createHookIngress, type HookHandler } from "./server/hook-ingress";
import { createHttpFetch } from "./server/http";
import { type BridgeLimits, createLimits } from "./server/limits";
import { attachLinkDecisionPath, attachLinkHandoffPath, attachLinkLocatePath } from "./server/link-feed/feed";
import { startConfiguredLinkIngress } from "./server/link-start";
import { createLeveledLogger, type LeveledLogger } from "./server/logger";
import { serveLoopback } from "./server/loopback-listener";
import { createStop } from "./server/shutdown";
import { type BridgeState, createBridgeState } from "./server/state";
import { sweepBoundedState } from "./state/bounded-map";
import { ensureTlsMaterial } from "./tls";

export { type AuthTokenState, loadOrCreateAuthState, loadOrCreateAuthToken } from "./auth-token";

/** How often the bounded maps (the feed's tracks and requests, the file-search cache) drop idle entries. */
const SWEEP_INTERVAL_MS = 300_000;

export type BridgeServerOptions = {
	port: number;
	version: string;
	auth: AuthTokenState;
	/** Unix socket the broski-link daemon connects to. */
	linkSocket?: string;
	/** The daemon's key file, which every upgrade on that socket must quote. */
	linkKeyFile?: string;
	bridgeLogger?: BridgeLogger;
	/** The bridge core that speaks the contract protocol; without it, the core serves no backend. */
	contract?: ContractOptions;
	/** Claude Code's terminal hook and its receiver (`server/claude-code-wiring.ts`); absent in tests that need neither. */
	claudeCode?: ClaudeCodeWiring;
	/** The bridge's MCP server at `/mcp` (`server/bridge-mcp.ts`); its tokens name this listener once it is bound. */
	mcp?: BridgeMcp;
};

export type BridgeServer = {
	/** Resolves once every async cleanup finished or the teardown budget elapsed. */
	stop: (force?: boolean) => Promise<TeardownResult>;
	connections: () => number;
	port: () => number;
	authToken: () => string;
	/** The token the terminal hook quotes; it opens the hook routes and nothing else. */
	hookToken: () => string;
	tls: () => { enabled: boolean; certSha256: string | null };
};

export async function createBridgeServer(options: BridgeServerOptions): Promise<BridgeServer> {
	const log = createLeveledLogger(options.bridgeLogger);
	const limits = createLimits();
	const hookToken = await hookTokenFor(options.claudeCode);
	const state = createBridgeState({ auth: options.auth, hookToken, limits, logInfo: log.logInfo });

	if (state.tlsEnabled) {
		state.tlsMaterial = await ensureTlsMaterial();
	} else {
		log.logInfo("[Security] BROSKI_TLS=0 set. Running WITHOUT transport encryption for direct connections.");
	}

	const contract = createContractSeam(options.contract, options.version, state.sendQueue, limits, log);
	options.claudeCode?.connect(contract);
	options.mcp?.connect(contract);
	attachLinkDecisionPath(contract.answer);
	attachLinkLocatePath(contract.locate);
	attachLinkHandoffPath(contract.handoff);
	const connections = createConnections({ state, log, limits, contract });

	state.linkIngress = await startConfiguredLinkIngress({
		linkSocket: options.linkSocket,
		linkKeyFile: options.linkKeyFile,
		state,
		connections,
		limits,
		log,
	});
	listenOnLoopback(options, { state, log, limits, connections });
	options.mcp?.listen(state.securePort, state.tlsMaterial?.certPath);
	state.sweepTimer = setInterval(() => sweepBoundedState(), SWEEP_INTERVAL_MS);
	contract.start();
	if (options.claudeCode) setTerminalHook(options.claudeCode, state, log.logInfo);

	return {
		stop: createStop({ state, log, contract, ...(options.mcp && { mcp: options.mcp }) }),
		connections: () => state.sockets.size,
		port: () => state.securePort,
		authToken: () => state.authToken,
		hookToken: () => state.hookToken,
		tls: () => ({
			enabled: !!state.tlsMaterial,
			certSha256: state.tlsMaterial?.certSha256 ?? null,
		}),
	};
}

interface ListenerParts {
	readonly state: BridgeState;
	readonly log: LeveledLogger;
	readonly limits: BridgeLimits;
	readonly connections: Connections;
}

/** The loopback listener: the hook routes, `/mcp`, the status probe and WebSocket upgrades; the link ingress stops if it cannot bind. */
function listenOnLoopback(options: BridgeServerOptions, { state, log, limits, connections }: ListenerParts): void {
	try {
		state.secureServer = serveLoopback({
			port: options.port,
			...(state.tlsMaterial && { tls: state.tlsMaterial }),
			fetch: createHttpFetch({
				state,
				log,
				limits,
				version: options.version,
				hookIngress: createHookIngress(hookHandlers(options.claudeCode)),
				...(options.mcp && { handleMcp: options.mcp.handle }),
			}),
			websocket: connections.websocketConfig,
		});
	} catch (error) {
		state.linkIngress?.stop();
		throw error;
	}
	state.securePort = state.secureServer.port ?? options.port;
}

function setTerminalHook(cc: ClaudeCodeWiring, state: BridgeState, log: (message: string) => void): void {
	const listener = {
		port: state.securePort,
		token: state.hookToken,
		tokenFile: cc.hookTokenFile,
		certPath: state.tlsMaterial?.certPath,
		log,
	};
	void setClaudeCodeTerminalHook(cc.terminalAsks, listener).catch((err) => {
		log(`[CC terminal hook] Install failed (non-fatal): ${toErrorMessage(err)}`);
	});
}

function hookHandlers(claudeCode: ClaudeCodeWiring | undefined): ReadonlyMap<BackendId, HookHandler> {
	return new Map<BackendId, HookHandler>(claudeCode?.receiver ? [["claude-code", claudeCode.receiver.handle]] : []);
}
