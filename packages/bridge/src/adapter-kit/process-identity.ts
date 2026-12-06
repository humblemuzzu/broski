/**
 * Which process a pid is: its number, and its start as `ps -o lstart=` reads it in UTC, which a later process given the
 * same number does not share. Claude Code writes the same reading into its register entries (`procStart`).
 */

import { execFile } from "node:child_process";

/** How the start of `pid` reads to `ps -o lstart=` in UTC; undefined when `ps` cannot say. */
export function processStart(pid: number): Promise<string | undefined> {
	return new Promise((resolve) => {
		execFile(
			"ps",
			["-o", "lstart=", "-p", String(pid)],
			{ timeout: 1_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
			(error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
		);
	});
}

/** Some process has the number `pid`, this user's or another's. */
export function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** `pid` is still the process that started at `start`: false once it is gone or the number is another process's. */
export async function runsAsStarted(pid: number, start: string): Promise<boolean> {
	return pidExists(pid) && (await processStart(pid)) === start;
}

const EXIT_POLL_MS = 25;

/** Resolves true once no process has the number `pid`, false if one still does after `ms`. */
export async function exitedWithin(pid: number, ms: number): Promise<boolean> {
	const until = Date.now() + ms;
	while (pidExists(pid)) {
		if (Date.now() >= until) return false;
		await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
	}
	return true;
}
