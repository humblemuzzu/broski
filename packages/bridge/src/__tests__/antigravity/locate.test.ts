/**
 * `AgentBackend.locate` on the Antigravity adapter: a terminal `agy` is found by the presence lock it holds, as `lsof`
 * lists the presence folder's open files. Another real process takes a real `flock` on the lock file, as a terminal
 * `agy` does (`lock-holder.ts`); the terminal may name the process itself or the leader of its process group.
 */

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentBackend, SessionRef } from "../../contract";
import { AnsweringAgy } from "./answering-agy";
import { makeBackend, tempRoot } from "./backend-rig";
import { lockHolder } from "./lock-holder";

function groupOf(pid: number): number {
	return Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
}

async function located(backend: AgentBackend, pid: number): Promise<SessionRef | undefined> {
	return backend.locate?.({ pid });
}

describe("a terminal agy", () => {
	test("is located by the lock it holds, by its pid or its group's, and not once it lets go", async () => {
		const paths = tempRoot();
		mkdirSync(paths.presenceDir, { recursive: true, mode: 0o700 });
		const backend = makeBackend(paths, new AnsweringAgy({}, {}).launch);
		const sessionId = "sess_terminal_001";
		const holder = await lockHolder(join(paths.presenceDir, `${sessionId}.lock`));
		try {
			expect(holder.first).toBe("held");
			const ref: SessionRef = { backend: "antigravity", sessionId };
			expect(await located(backend, holder.pid)).toEqual(ref);
			expect(await located(backend, groupOf(holder.pid))).toEqual(ref);
			expect(await located(backend, 1)).toBeUndefined();

			await holder.quit();
			const deadline = Date.now() + 5_000;
			while ((await located(backend, holder.pid)) !== undefined) {
				if (Date.now() > deadline) throw new Error("the lock let go is still located");
				await Bun.sleep(100);
			}
		} finally {
			await holder.quit();
			await backend.dispose();
		}
	});
});
