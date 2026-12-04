/**
 * A holder process (`holder.ts`): `<bridge> <subcommand> <dir>`, its spec read whole from stdin. Run as the bridge
 * binary itself (`src/index.ts`, `src/bootstrap.ts`) or, from source, as a backend's own holder entry.
 */

import type { Holder } from "./holder";

/** `holderOf` answers undefined for a spec this holder cannot run, which exits 2. */
export async function runHolder(
	subcommand: string,
	holderOf: (dir: string, spec: string) => Holder | undefined,
	argv: readonly string[] = process.argv,
): Promise<never> {
	const at = argv.indexOf(subcommand);
	const dir = at === -1 ? undefined : argv[at + 1];
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
	const holder = dir === undefined ? undefined : holderOf(dir, Buffer.concat(chunks).toString("utf8"));
	if (holder === undefined) process.exit(2);
	try {
		await holder.start();
	} catch {
		process.exit(1);
	}
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => holder.stop());
	await holder.done;
	process.exit(0);
}
