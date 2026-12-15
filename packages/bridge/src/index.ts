import packageMeta from "../package.json";
import { HOLDER_SUBCOMMAND as CC_HOLDER_SUBCOMMAND } from "./backends/claude-code/holder/protocol";
import { HOLDER_SUBCOMMAND as PI_HOLDER_SUBCOMMAND } from "./backends/pi/holder/protocol";
import { type CliOptions, parseCli, printHelp } from "./cli";
import { isCompiledBinary } from "./compiled-binary";
import { MCP_RELAY_SUBCOMMAND } from "./mcp/relay-names";

async function runVersion(): Promise<void> {
	const { CURRENT_PLATFORM } = await import("./platform");
	const ver = packageMeta.version ?? "0.1.0";
	const mode = isCompiledBinary() ? "(compiled binary)" : "(dev mode - bun)";
	console.log(`broski v${ver} ${mode}`);
	console.log(`Platform: ${CURRENT_PLATFORM}-${process.arch}`);
}

/** The subcommands only Broski starts: a hosted session's holder, and the MCP relay an agent runs. */
async function runInternal(subcommand: string | undefined): Promise<void> {
	if (subcommand === PI_HOLDER_SUBCOMMAND) {
		const { runHolder } = await import("./backends/pi/holder/main");
		await runHolder();
	}
	if (subcommand === CC_HOLDER_SUBCOMMAND) {
		const { runHolder } = await import("./backends/claude-code/holder/main");
		await runHolder();
	}
	if (subcommand === MCP_RELAY_SUBCOMMAND) {
		const { runMcpRelay } = await import("./mcp/stdio-relay");
		await runMcpRelay();
	}
}

async function runUpdate(): Promise<void> {
	const { performUpdate } = await import("./updater");
	const ok = await performUpdate(packageMeta.version ?? "0.1.0", (msg) => console.log(msg));
	if (!ok) process.exitCode = 1;
}

async function runDoctorCommand(cli: CliOptions): Promise<void> {
	const { runDoctor } = await import("./doctor");
	await runDoctor({
		json: cli.doctorJson,
		fix: cli.doctorFix,
		deep: cli.doctorDeep,
		profile: cli.doctorProfile as "all" | "network" | "pairing" | "agents" | "daemon" | "security",
		export: cli.doctorExport,
	});
}

async function runSetup(cli: CliOptions): Promise<void> {
	const { runOnboardingWizard } = await import("./wizard/onboarding");
	if (cli.nonInteractive) {
		await runOnboardingWizard(null, {
			nonInteractive: true,
			agents: cli.setupAgents.length > 0 ? cli.setupAgents : undefined,
			tls: cli.setupNoTls ? false : (cli.setupTls ?? undefined),
			daemon: cli.setupNoDaemon ? false : cli.daemon ? true : undefined,
			port: cli.bridgePort !== 18274 ? cli.bridgePort : undefined,
		});
		return;
	}
	const { ClackPrompter } = await import("./wizard");
	await runOnboardingWizard(new ClackPrompter(), { quick: cli.setupQuick, advanced: cli.setupAdvanced });
}

async function runWizard(subCommand: "configure" | "troubleshoot"): Promise<void> {
	const { ClackPrompter } = await import("./wizard");
	const prompter = new ClackPrompter();
	if (subCommand === "configure") {
		const { runConfigure } = await import("./wizard/configure");
		await runConfigure(prompter);
		return;
	}
	const { runTroubleshootWizard } = await import("./wizard/troubleshoot");
	await runTroubleshootWizard(prompter);
}

async function runDaemonCommand(
	cli: CliOptions,
	subCommand: "install" | "uninstall" | "status" | "stop" | "restart",
): Promise<void> {
	const commands = await import("./commands/daemon-service");
	switch (subCommand) {
		case "install":
			return commands.runInstall(cli.linkBin);
		case "uninstall":
			return commands.runUninstall();
		case "status":
			return commands.runStatus();
		case "stop":
			return commands.runStop();
		case "restart":
			return commands.runRestart();
	}
}

/** Runs the subcommand `cli` names; false when it names none of them, so the bridge serves. */
async function runSubcommand(cli: CliOptions): Promise<boolean> {
	const { subCommand } = cli;
	switch (subCommand) {
		case "version":
			await runVersion();
			return true;
		case "update":
			await runUpdate();
			return true;
		case "doctor":
			await runDoctorCommand(cli);
			return true;
		case "setup":
			await runSetup(cli);
			return true;
		case "configure":
		case "troubleshoot":
			await runWizard(subCommand);
			return true;
		case "logs": {
			const { runLogs } = await import("./logs");
			await runLogs(cli);
			return true;
		}
		case "install":
		case "uninstall":
		case "status":
		case "stop":
		case "restart":
			await runDaemonCommand(cli, subCommand);
			return true;
		default:
			return false;
	}
}

async function main(): Promise<void> {
	await runInternal(process.argv[2]);
	const cli = parseCli(process.argv, process.env);

	if (cli.help) {
		printHelp();
		return;
	}
	if (cli.subCommand === "version") {
		await runVersion();
		return;
	}

	// Load persisted config early so remaining subcommands behave consistently.
	const { readConfig } = await import("./config");
	const config = await readConfig();

	// Apply config defaults only when user didn't explicitly override via env/CLI.
	if (!process.env.BROSKI_TLS) {
		process.env.BROSKI_TLS = config.security.tls ? "1" : "0";
	}

	if (await runSubcommand(cli)) return;
	const { runServe } = await import("./serve");
	await runServe(cli, config);
}

void main();
