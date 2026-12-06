/**
 * A real job in a process group of its own, as a shell runs one in front of a terminal: its launcher leads the group
 * (the id a terminal names), and `program` is the process the script says runs the agent: `$$` for a script that
 * `exec`s it, `$!` for one that starts it as a child, as `npx` or a wrapper does.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { processIdentities } from "../../adapter-kit/process-identity";

export interface Job {
	readonly group: number;
	readonly program: number;
	end(): void;
}

/** `script` prints the program's pid on its first line. */
export async function startJob(script: string): Promise<Job> {
	const launcher = spawn("/bin/sh", ["-c", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
	const lines = createInterface({ input: launcher.stdout });
	const { value } = await lines[Symbol.asyncIterator]().next();
	lines.close();
	launcher.stdout.destroy();
	launcher.unref();
	const group = launcher.pid;
	if (group === undefined) throw new Error("the job did not start");
	return {
		group,
		program: Number(value),
		end: () => {
			try {
				process.kill(-group, "SIGKILL");
			} catch {
				// Already gone.
			}
		},
	};
}

/** A job whose launcher becomes the agent. */
export const execJob = (): Promise<Job> => startJob("echo $$; exec sleep 300");

/** A job whose launcher starts the agent and waits for it. */
export const launchedJob = (): Promise<Job> => startJob("sleep 300 & echo $!; wait");

/** The process group `pid` is in, as `ps` reads it. */
export async function groupOf(pid: number): Promise<number> {
	const group = (await processIdentities([pid]))?.get(pid)?.group;
	if (group === undefined) throw new Error(`no process ${pid}`);
	return group;
}
