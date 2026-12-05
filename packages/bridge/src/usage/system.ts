/** What the plan readers reach on the machine: the clock and the commands they run. Tests hand in their own. */

export interface UsageSystem {
	now(): number;
	/** The command's stdout when it exits 0 within `timeoutMs`, else undefined. */
	run(argv: readonly string[], timeoutMs: number): Promise<string | undefined>;
}

export function machineSystem(env?: Readonly<Record<string, string>>): UsageSystem {
	return {
		now: () => Date.now(),
		run: (argv, timeoutMs) => run(argv, timeoutMs, env),
	};
}

async function run(
	argv: readonly string[],
	timeoutMs: number,
	env?: Readonly<Record<string, string>>,
): Promise<string | undefined> {
	let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
	try {
		proc = Bun.spawn([...argv], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			detached: true,
			...(env !== undefined && { env }),
		});
	} catch {
		return undefined;
	}
	const timer = setTimeout(() => killGroup(proc), timeoutMs);
	try {
		const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		return code === 0 ? stdout : undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** The command and whatever it started (`agy usage` starts the user's MCP servers), as it leads a group of its own. */
function killGroup(proc: Bun.Subprocess): void {
	try {
		process.kill(-proc.pid, "SIGKILL");
	} catch {
		proc.kill("SIGKILL");
	}
}
