/**
 * A bridge the daemon runs, in a process group of its own, ends when the daemon ends without a word (killed outright):
 * a real process watching its parent, started by a stand-in daemon that then exits, notices it was left.
 */

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MODULE = join(import.meta.dir, "..", "serve", "parent-watch.ts");

test("a bridge whose parent ended without a word stops itself", async () => {
	const dir = mkdtempSync(join(tmpdir(), "broski-parent-watch-"));
	try {
		const marker = join(dir, "gone");
		const script = `
			const { writeFileSync } = await import("node:fs");
			const { watchParent } = await import(${JSON.stringify(MODULE)});
			const started = process.ppid;
			watchParent(() => { writeFileSync(${JSON.stringify(marker)}, String(started)); process.exit(0); });
			await Bun.sleep(30_000);
		`;
		const daemon = Bun.spawn(
			["/bin/sh", "-c", `"$0" -e "$1" >/dev/null & echo $!; sleep 1.5`, process.execPath, script],
			{ stdout: "pipe" },
		);
		const bridge = Number((await new Response(daemon.stdout).text()).trim());
		await daemon.exited;

		const deadline = Date.now() + 5_000;
		while (!existsSync(marker)) {
			if (Date.now() > deadline) {
				process.kill(bridge, "SIGKILL");
				throw new Error("the bridge never noticed its parent was gone");
			}
			await Bun.sleep(50);
		}
		expect(readFileSync(marker, "utf8")).toBe(String(daemon.pid));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
