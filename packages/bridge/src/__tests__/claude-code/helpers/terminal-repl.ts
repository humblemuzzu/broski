/**
 * A real `claude` REPL in a terminal, on Bun's PTY. It is the one process 2.1.336 registers with the `cli` entrypoint (a
 * run without a terminal rewrites `cli` to `sdk-cli`), so the adapter takes it for a process a person sits at.
 * Onboarding, the theme, the test key and the project's trust are answered in `.claude.json` first, and the official
 * marketplace is not fetched (it would leave the scripted endpoint).
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const START_MS = 20_000;

export interface ReplOptions {
	readonly cliPath: string;
	readonly configDir: string;
	readonly projectDir: string;
	readonly env: Readonly<Record<string, string>>;
	readonly sessionId: string;
	readonly extraArgs?: readonly string[];
}

export interface TerminalRepl {
	/** Types `text` and presses Return, as a person at the terminal does; a send that fails ends the REPL. */
	send(text: string): Promise<void>;
	stop(): Promise<void>;
}

export interface RegisterEntry {
	readonly pid?: number;
	readonly entrypoint?: string;
	readonly status?: string;
}

/** The register entry a running CLI wrote for `sessionId`, if any. */
export function registerEntryOf(configDir: string, sessionId: string): RegisterEntry | undefined {
	const dir = join(configDir, "sessions");
	if (!existsSync(dir)) return undefined;
	for (const name of readdirSync(dir).filter((file) => /^\d+\.json$/.test(file))) {
		const entry = JSON.parse(readFileSync(join(dir, name), "utf8"));
		if (entry.sessionId === sessionId) return entry;
	}
	return undefined;
}

/** Started once the REPL waits at its prompt; a start that fails ends the REPL it opened. */
export async function startRepl(options: ReplOptions): Promise<TerminalRepl> {
	answerFirstStart(options.configDir, options.projectDir);
	const env = { ...options.env, TERM: "xterm-256color", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1" };
	const args = [options.cliPath, "--session-id", options.sessionId, ...(options.extraArgs ?? [])];
	// Terminal options, not a `new Bun.Terminal`: only then does the child lead its own session with the terminal as its
	// controlling tty, as in a terminal a person opens; with a passed-in `Bun.Terminal` it has no controlling tty.
	const repl = Bun.spawn(args, { cwd: options.projectDir, env, terminal: { cols: 120, rows: 40 } });
	const stop = async () => {
		repl.kill();
		await repl.exited;
		repl.terminal?.close();
	};
	return stoppedOnFailure(stop, async () => {
		const terminal = repl.terminal;
		if (terminal === undefined) throw new Error("Bun gave the REPL no terminal");
		await atPrompt(options);
		return {
			send: (text) =>
				stoppedOnFailure(stop, async () => {
					terminal.write(text);
					await Bun.sleep(300);
					terminal.write("\r");
				}),
			stop,
		};
	});
}

async function atPrompt(options: ReplOptions): Promise<void> {
	const deadline = Date.now() + START_MS;
	while (registerEntryOf(options.configDir, options.sessionId)?.status !== "idle") {
		if (Date.now() > deadline) throw new Error("the REPL did not reach its prompt");
		await Bun.sleep(50);
	}
}

async function stoppedOnFailure<T>(stop: () => Promise<void>, work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		await stop();
		throw error;
	}
}

function answerFirstStart(configDir: string, projectDir: string): void {
	const file = join(configDir, ".claude.json");
	const kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
	const trusted = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
	const state = {
		...kept,
		hasCompletedOnboarding: true,
		theme: "dark",
		customApiKeyResponses: { approved: ["test"] },
		projects: { ...kept.projects, [projectDir]: { ...kept.projects?.[projectDir], ...trusted } },
	};
	writeFileSync(file, JSON.stringify(state));
}
