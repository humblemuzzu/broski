import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import packageMeta from "../../package.json";
import { stopHolders } from "../adapter-kit/holder/holders";
import * as claudeHolders from "../backends/claude-code/holder/holders";
import * as piHolders from "../backends/pi/holder/holders";
import {
	checkPortInUse,
	type DaemonConfig,
	type DaemonStatus,
	findBroskiServers,
	getBroskiBinaryPath,
	getDaemonStatus,
	getKillPortHint,
	getProcessOnPort,
	getSleepPreventionTip,
	getTailLogsHint,
	installDaemon,
	isCompiledBinary,
	killProcess,
	getBunPath as platformGetBunPath,
	restartDaemon,
	stopDaemon,
	uninstallDaemon,
} from "../platform";
import { hookTokenFile, removeClaudeCodeTerminalHook } from "../server/claude-code-hooks";
import { defaultTlsPaths } from "../tls";
import { getConfiguredPort } from "./config-port";

const BROSKI_LOG_DIR = resolve(homedir(), ".broski", "logs");

export async function runInstall(linkBin?: string): Promise<void> {
	console.log("Installing Broski as background service...\n");

	const status = await getDaemonStatus();
	if (status.installed) {
		console.log("Warning: Broski is already installed as a background service.");
		console.log("   Run `broski uninstall` first if you want to reinstall.");
		console.log("   Run `broski status` to check if it's running.");
		return;
	}

	await mkdir(BROSKI_LOG_DIR, { recursive: true });
	console.log(`  Created log directory: ${BROSKI_LOG_DIR}`);

	const binaryPath = getBroskiBinaryPath();
	console.log(`  Binary: ${binaryPath}`);

	if (!isCompiledBinary()) {
		const bunPath = await platformGetBunPath();
		console.log(`  Bun path: ${bunPath}`);
	}

	const config: DaemonConfig = {
		binaryPath,
		args: ["--daemon"],
		logDir: BROSKI_LOG_DIR,
		workDir: homedir(),
		linkBinaryPath: linkBin,
	};

	try {
		await installDaemon(config);
	} catch (err) {
		console.error(`  Failed to install service: ${err}`);
		return;
	}

	await Bun.sleep(1000);

	await reportInstallResult();
}

async function reportInstallResult(): Promise<void> {
	const status = await getDaemonStatus();
	if (!status.running) {
		console.log("\n   Service installed but may not be running.");
		console.log("   Check status with: broski status");
		console.log(`   Check logs: ${getTailLogsHint()}`);
		return;
	}

	console.log("\n  Broski Link installed and running!");
	console.log("\n   The bridge will now:");
	console.log("   - Start automatically when you log in");
	console.log("   - Stay running in the background");
	console.log("   - Restart automatically if it crashes");
	console.log("\n   Commands:");
	console.log("   - broski status    - Check if running");
	console.log("   - broski stop      - Stop the service");
	console.log("   - broski uninstall - Remove the service");
	console.log(`\n   Logs: ${BROSKI_LOG_DIR}/ (link.log, bridge.log)`);

	const sleepTip = getSleepPreventionTip();
	if (sleepTip) {
		console.log(`\n   Tip: ${sleepTip}`);
	}
}

export async function runUninstall(): Promise<void> {
	console.log("Uninstalling Broski background service...\n");

	const status = await getDaemonStatus();
	if (!status.installed) {
		console.log("  Broski is not installed as a background service.");
		await removeTerminalHook();
		return;
	}

	try {
		await uninstallDaemon();
		console.log("  Service removed");
	} catch (err) {
		console.error(`  Failed to uninstall service: ${err}`);
		return;
	}
	await stopHostedSessions();
	await removeTerminalHook();

	console.log("\n  Broski background service uninstalled.");
	console.log("   The bridge will no longer start automatically.");
	console.log("   Run `broski` to start it manually when needed.");
}

/** A bridge run in the foreground installs the hook too, so it goes whether or not a service was installed. */
function removeTerminalHook(): Promise<void> {
	return removeClaudeCodeTerminalHook({
		certPath: defaultTlsPaths().certPath,
		tokenFile: hookTokenFile(),
		log: (line) => console.log(`  ${line}`),
	});
}

export async function runStatus(): Promise<void> {
	console.log("Broski Bridge Status\n");

	const status = await getDaemonStatus();
	printServiceState(status);
	printActiveProcesses();

	const configuredPort = await getConfiguredPort();
	const portInUse = await checkPortInUse(configuredPort);
	console.log(`\nPort ${configuredPort}: ${portInUse ? "  In use (bridge is listening)" : "  Not in use"}`);

	printLogFiles();

	const ver = packageMeta.version ?? "0.1.0";
	console.log(`\nVersion:            v${ver}`);
	await printUpdateState();

	if (!status.installed) {
		console.log("\n   Tip: Run `broski install` to enable Always On mode");
	}
}

function printServiceState(status: DaemonStatus): void {
	console.log(`Broski Link service: ${status.installed ? "  Installed" : "  Not installed"}`);
	if (!status.installed) return;

	console.log(`Service status:      ${status.running ? "  Running" : "  Not running"}`);
	if (status.pid) {
		console.log(`Process ID:          ${status.pid}`);
	}
	if (status.configPath) {
		console.log(`Service config:      ${status.configPath}`);
	}
}

function printActiveProcesses(): void {
	const pids = findBroskiServers();
	if (pids.length === 0) return;

	console.log(`\nActive processes:   ${pids.length} found`);
	for (const pid of pids) {
		console.log(`  PID ${pid}`);
	}
}

function printLogFiles(): void {
	console.log(`\nLog files:          ${BROSKI_LOG_DIR}/`);
	console.log(`  - link.log         - broski-link output`);
	console.log(`  - bridge.log       - Standard output`);
	console.log(`  - bridge.error.log - Error output`);
}

async function printUpdateState(): Promise<void> {
	const { getLastUpdateCheck } = await import("../updater");
	const lastCheck = await getLastUpdateCheck();
	if (!lastCheck) return;

	console.log(`Last update check:  ${lastCheck.checkedAt}`);
	if (lastCheck.updateAvailable) {
		console.log(`  Update available: v${lastCheck.latestVersion}`);
		console.log(`  Run \`broski update\` to install`);
	} else {
		console.log(`  Up to date`);
	}
}

/** Hosted sessions outlive the bridge in their holders (`adapter-kit/holder/`): stopping Broski stops them too. */
async function stopHostedSessions(): Promise<void> {
	const roots = [
		["Pi", piHolders.defaultHoldersRoot()],
		["Claude Code", claudeHolders.defaultHoldersRoot()],
	] as const;
	for (const [agent, root] of roots) {
		const stopped = await stopHolders(root);
		if (stopped > 0)
			console.log(`  Stopped ${stopped} ${agent} session${stopped === 1 ? "" : "s"} the bridge was running`);
	}
}

/** The holders and the agents they run, which a sweep of stray bridge processes leaves alone. */
function heldPids(): ReadonlySet<number> {
	return new Set([
		...piHolders.holderPids(piHolders.defaultHoldersRoot()),
		...claudeHolders.holderPids(claudeHolders.defaultHoldersRoot()),
	]);
}

export async function runStop(): Promise<void> {
	console.log("Stopping Broski bridge...\n");
	await stopHostedSessions();

	const status = await getDaemonStatus();
	if (status.installed) {
		await stopDaemon();
		console.log("  Sent stop signal to background service");
		console.log("\n   Note: The service will restart automatically (KeepAlive is enabled).");
		console.log("   To stop permanently, run: broski uninstall");
		return;
	}

	const configuredPort = await getConfiguredPort();
	const portProc = await getProcessOnPort(configuredPort);
	if (portProc && portProc.pid !== process.pid) {
		killProcess(portProc.pid);
		console.log(`\n  Stopped bridge process (PID ${portProc.pid})`);
	} else {
		const pids = findBroskiServers();
		if (pids.length > 0) {
			for (const pid of pids) {
				killProcess(pid);
			}
			console.log("\n  Stopped running Broski processes");
		} else {
			console.log("\n  No running Broski bridge found");
		}
	}
}

export async function runRestart(): Promise<void> {
	console.log("Restarting Broski bridge...\n");
	const port = await getConfiguredPort();

	const status = await getDaemonStatus();
	if (!status.installed) {
		console.log("   Background service not installed.");
		console.log("   Run: broski install");
		return;
	}

	console.log("Stopping service...");
	await stopDaemon();
	if (!(await freePort(port))) {
		console.log(`  Failed to free port. Try: ${getKillPortHint(port)}`);
		return;
	}

	console.log("Starting service...");
	await restartDaemon();
	if (await listening(port)) {
		console.log("  Bridge restarted successfully");
		console.log(`  Listening on port ${port}`);
	} else {
		console.log("   Service started but port not yet listening");
		console.log(`   Check: ${getTailLogsHint()}`);
	}
}

/** Ends what holds the port and every stray bridge, sparing the holders and their agents; whether the port is free. */
async function freePort(port: number): Promise<boolean> {
	for (let i = 0; i < 5; i++) {
		const proc = await getProcessOnPort(port);
		if (!proc) break;
		killProcess(proc.pid);
		await Bun.sleep(300);
	}
	const held = heldPids();
	for (const pid of findBroskiServers().filter((pid) => !held.has(pid))) killProcess(pid);
	await Bun.sleep(500);
	for (let i = 0; i < 6; i++) {
		if (!(await checkPortInUse(port))) return true;
		await Bun.sleep(500);
	}
	return false;
}

async function listening(port: number): Promise<boolean> {
	process.stdout.write("Waiting for bridge");
	try {
		for (let i = 0; i < 60; i++) {
			await Bun.sleep(500);
			process.stdout.write(".");
			if (await checkPortInUse(port)) return true;
		}
		return false;
	} finally {
		console.log("");
	}
}
