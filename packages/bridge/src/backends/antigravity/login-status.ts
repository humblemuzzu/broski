/**
 * `agy login --status` (agy 1.5.28+), the sign-in as agy's own subcommand reports it: it opens no session and writes
 * nothing. It exits 0 signed in, its account on stdout, which is never read; signed out, it exits 1 with
 * "Error: not signed in; run 'agy login' to sign in" on stderr. An `agy` before 1.5.28 has no `login` and refuses the
 * stray argument ("unexpected argument", exit 2, since 1.1.18).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { phoneText } from "../../adapter-kit/phone-text";
import type { SignIn } from "./catalog/catalogs";
import type { AgyCli } from "./install";

export const LOGIN_STATUS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_CHARS = 64 * 1024;
const NOT_SIGNED_IN = /\bnot signed in\b/i;

export type LoginStatus = Extract<SignIn, { kind: "signed_in" | "signed_out" }>;

interface Ran {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/**
 * What `agy login --status` says of the sign-in; undefined when it says nothing of it: an older `agy`, any other
 * failure, a run past `timeoutMs` (ended with everything it started) or one that could not start.
 */
export async function loginStatus(
	cli: Extract<AgyCli, { found: true }>,
	env: Readonly<Record<string, string>>,
	timeoutMs = LOGIN_STATUS_TIMEOUT_MS,
): Promise<LoginStatus | undefined> {
	const ran = await run(cli.path, ["login", "--status"], env, timeoutMs);
	if (ran === undefined) return undefined;
	if (ran.code === 0) return { kind: "signed_in" };
	const said = [ran.stderr, ran.stdout].map((text) => text.trim()).find((text) => NOT_SIGNED_IN.test(text));
	return said === undefined ? undefined : { kind: "signed_out", text: phoneText(said) };
}

/** `detached`: the command leads a process group of its own, so a timeout ends what it started too. */
function run(
	path: string,
	args: readonly string[],
	env: Readonly<Record<string, string>>,
	timeoutMs: number,
): Promise<Ran | undefined> {
	return new Promise((resolve) => {
		const child = spawn(path, [...args], { env: { ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
		const output = { stdout: "", stderr: "" };
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child);
		}, timeoutMs);
		for (const stream of ["stdout", "stderr"] as const) {
			child[stream]?.setEncoding("utf8").on("data", (chunk: string) => {
				output[stream] = (output[stream] + chunk).slice(0, MAX_OUTPUT_CHARS);
			});
		}
		child.on("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(timedOut || code === null ? undefined : { code, ...output });
		});
	});
}

function killGroup(child: ChildProcess): void {
	try {
		if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
	} catch {
		child.kill("SIGKILL");
	}
}
