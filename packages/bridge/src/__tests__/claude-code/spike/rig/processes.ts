/**
 * Pids of running `binary` processes that belong to this test worker: descendants of this process (spawned by a
 * test or a bridge it started) plus any reparented orphan whose working directory is inside a Claude home this
 * worker created. Under `bun test --parallel` other workers run the same CLI in their own homes, and a global scan
 * would blame this file for their live processes.
 */
export function processesOf(binary: string): number[] {
	const ps = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,command="], { stdout: "pipe", stderr: "ignore" });
	const rows = ps.stdout
		.toString()
		.split("\n")
		.flatMap((line) => {
			const match = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
			return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), argv: match[3] }] : [];
		});
	const children = new Map<number, number[]>();
	for (const row of rows) {
		const siblings = children.get(row.ppid);
		if (siblings) siblings.push(row.pid);
		else children.set(row.ppid, [row.pid]);
	}
	const own = new Set<number>();
	const queue = [...(children.get(process.pid) ?? [])];
	while (queue.length > 0) {
		const pid = queue.pop() as number;
		if (own.has(pid)) continue;
		own.add(pid);
		queue.push(...(children.get(pid) ?? []));
	}

	const matching = rows.filter((row) => row.argv === binary);
	const found: number[] = [];
	const foreign: number[] = [];
	for (const row of matching) {
		if (own.has(row.pid)) found.push(row.pid);
		else foreign.push(row.pid);
	}
	if (foreign.length > 0) {
		const lsof = Bun.spawnSync(["lsof", "-a", "-d", "cwd", "-Fn", "-p", foreign.join(",")], {
			stdout: "pipe",
			stderr: "ignore",
		});
		const prefix = `broski-claude-home-${process.pid}-`;
		let pid: number | undefined;
		for (const line of lsof.stdout.toString().split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("n") && pid !== undefined && line.includes(prefix)) found.push(pid);
		}
	}
	return found.sort((a, b) => a - b);
}

/** Waits until none of `binary`'s processes outside `before` is alive; returns the survivors. */
export async function waitForNoNewProcesses(binary: string, before: number[], timeoutMs = 10_000): Promise<number[]> {
	const known = new Set(before);
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const survivors = processesOf(binary).filter((pid) => !known.has(pid));
		if (survivors.length === 0 || Date.now() > deadline) return survivors;
		await Bun.sleep(200);
	}
}
