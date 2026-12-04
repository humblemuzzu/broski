import { homedir } from "node:os";
import { join } from "node:path";
import packageMeta from "../../package.json";
import { type AntigravityBackendOptions, antigravityBackendFactory } from "../backends/antigravity/factory";
import { presenceDirOf, voidDirOf } from "../backends/antigravity/install";
import { piBackendFactory } from "../backends/pi/factory";
import { HOLDER_SUBCOMMAND } from "../backends/pi/holder/protocol";
import { agentDirOf } from "../backends/pi/pi-install";
import { defaultLinkDirectory } from "../backends/pi/terminal/link";
import { type BroskiConfig, readConfig } from "../config";
import type { BackendFactory, BackendId } from "../contract";
import { fileLock } from "../platform/file-lock";
import { fitImageBase64 } from "../platform/image-fit";
import { bridgeEnv } from "../platform/shell-env";
import { machineStats } from "../stats/service";
import { machineSystem } from "../usage/system";
import { machineUsage } from "../usage/usage-reader";
import { resolveAgyCli } from "./antigravity-cli-path";
import { antigravityMcp } from "./antigravity-mcp";
import type { BridgeMcp, BroskiMcpIssuer } from "./bridge-mcp";
import type { ClaudeCodeWiring } from "./claude-code-wiring";
import type { ContractOptions } from "./contract-seam";
import { holderCommand } from "./holder-command";
import { journalsIn } from "./json-lines-journal";
import { phoneWriting } from "./phone-writing";
import { resolvePiCli } from "./pi-cli-path";
import { loadConfiguredAdapters } from "./plugin-loader";

/**
 * Pi as the user installed it, with the bridge's environment (the login shell's by the time backends start,
 * `platform/shell-env.ts`) and the link to terminal `pi` processes, unless the config turns it off (`pi.terminalLink`).
 */
const piBackend =
	(holdersRoot: string): BackendFactory =>
	async (host) => {
		const config = await readConfig();
		const env = bridgeEnv();
		return piBackendFactory({
			install: {
				cli: resolvePiCli(config.pi.cliPath),
				env,
				agentDir: agentDirOf(env),
				appendSystemPrompt: phoneWriting(config.phoneWriting),
			},
			hostDir: join(homedir(), ".broski", "pi"),
			holders: { root: holdersRoot, command: holderCommand(HOLDER_SUBCOMMAND) },
			link: { enabled: config.pi.terminalLink !== false, directory: defaultLinkDirectory() },
			...(config.pi.maxSessions !== undefined && { maxHosted: config.pi.maxSessions }),
			fitImage: fitImageBase64,
		})(host);
	};

/**
 * The user's `agy`, with the bridge's environment and nothing added to it, started in an empty folder the bridge owns
 * (`antigravity/install.ts`), the sessions the bridge made kept beside it.
 */
export function antigravityOptions(
	config: BroskiConfig,
	env: Readonly<Record<string, string>>,
	log: (message: string) => void,
	planSeen: (plan: string) => void,
	mcpIssuer?: BroskiMcpIssuer,
): AntigravityBackendOptions {
	const agyLog = (message: string) => log(`[antigravity] ${message}`);
	const appendSystemPrompt = phoneWriting(config.phoneWriting);
	return {
		install: {
			cli: resolveAgyCli(config.antigravity.cliPath),
			env,
			voidDir: voidDirOf(),
			presenceDir: presenceDirOf(env),
			...(appendSystemPrompt !== undefined && { appendSystemPrompt }),
		},
		bridgeVersion: packageMeta.version,
		fileLock,
		fitImage: fitImageBase64,
		journal: journalsIn(join(homedir(), ".broski", "antigravity"), agyLog),
		...(config.antigravity.maxSessions !== undefined && { maxSessions: config.antigravity.maxSessions }),
		...(mcpIssuer !== undefined && { mcpServer: antigravityMcp(mcpIssuer) }),
		log: agyLog,
		planSeen,
	};
}

function antigravityBackend(
	log: (message: string) => void,
	planSeen: (plan: string) => void,
	mcpIssuer?: BroskiMcpIssuer,
): BackendFactory {
	return async (host) =>
		antigravityBackendFactory(antigravityOptions(await readConfig(), bridgeEnv(), log, planSeen, mcpIssuer))(host);
}

/**
 * The `agy` whose `agy usage --json` the Usage tab samples, every 15 minutes in the background, each run starting the
 * user's MCP servers: none unless the person uses Antigravity, having chosen it (`agents.antigravity`) or opened it
 * through the bridge (`used`, agy having named their plan). A config written before Antigravity was offered has no
 * choice of it, and the backend is registered whatever the key says.
 */
export function antigravityUsageCli(config: BroskiConfig, used: () => boolean): () => string | undefined {
	return () => {
		if (!config.agents.antigravity && !used()) return undefined;
		const resolved = resolveAgyCli(config.antigravity.cliPath);
		return resolved.found ? resolved.path : undefined;
	};
}

export interface ContractBackendsDeps {
	readonly claudeCode: ClaudeCodeWiring;
	readonly config: BroskiConfig;
	readonly mcp: BridgeMcp;
	readonly log: (message: string) => void;
	/** `~/.broski/pi-hosts` in production (`serve.ts`): Pi takes over every holder it finds there when it starts. */
	readonly piHoldersRoot: string;
}

/**
 * The backends the bridge core serves, Pi, Claude Code, Antigravity and the config's third-party adapters, and the
 * usage of the plans they run on.
 */
export function contractOptions(deps: ContractBackendsDeps): ContractOptions {
	let antigravityPlan: string | undefined;
	const builtIn: ReadonlyArray<readonly [BackendId, BackendFactory]> = [
		["pi", piBackend(deps.piHoldersRoot)],
		["claude-code", deps.claudeCode.backend],
		["antigravity", antigravityBackend(deps.log, (plan) => (antigravityPlan = plan), deps.mcp.issuer("antigravity"))],
	];
	const plugins = loadConfiguredAdapters(
		deps.config.adapters,
		builtIn.map(([id]) => id),
		{
			env: bridgeEnv,
			mcp: (backend) => deps.mcp.issuer(backend),
			phoneWriting: phoneWriting(deps.config.phoneWriting),
			fitImage: fitImageBase64,
			stateRoot: join(homedir(), ".broski", "adapters"),
			log: deps.log,
		},
	);
	return {
		backends: [...builtIn, ...plugins],
		usage: (log) => {
			const env = bridgeEnv();
			return machineUsage(
				machineSystem(env),
				join(homedir(), ".broski"),
				log,
				deps.claudeCode.plan,
				() => antigravityPlan,
				[],
				antigravityUsageCli(deps.config, () => antigravityPlan !== undefined),
			);
		},
		stats: (log) => machineStats(agentDirOf(process.env), join(homedir(), ".broski"), log),
	};
}
