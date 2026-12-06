/**
 * `AgentBackend.locate` on the Antigravity adapter: a terminal `agy` is found by the presence lock a process of the
 * terminal's foreground group holds, as `lsof` lists the presence folder's open files. Another real process takes a
 * real `flock` on the lock file, as a terminal `agy` does (`lock-holder.ts`); this process is the bridge, which holds
 * the lock of every session it hosts and is no terminal's `agy`.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Listing, PresenceHolders } from "../../backends/antigravity/live/lock-holders";
import type { AgentBackend, Located, SessionRef } from "../../contract";
import { fileLock } from "../../platform/file-lock";
import { groupOf } from "../helpers/job";
import { AnsweringAgy } from "./answering-agy";
import { makeBackend, tempRoot } from "./backend-rig";
import { lockHolder } from "./lock-holder";

async function located(backend: AgentBackend, group: number): Promise<Located> {
	return backend.locate?.({ group });
}

describe("a terminal agy", () => {
	test("is located by the lock a process of its group holds, and not once it lets go", async () => {
		const paths = tempRoot();
		mkdirSync(paths.presenceDir, { recursive: true, mode: 0o700 });
		const backend = makeBackend(paths, new AnsweringAgy({}, {}).launch);
		const sessionId = "sess_terminal_001";
		const holder = await lockHolder(join(paths.presenceDir, `${sessionId}.lock`));
		try {
			expect(holder.first).toBe("held");
			const ref: SessionRef = { backend: "antigravity", sessionId };
			const group = await groupOf(holder.pid);
			expect(await located(backend, group)).toEqual(ref);
			expect(await located(backend, 1)).toBeUndefined();

			await holder.quit();
			const deadline = Date.now() + 5_000;
			while ((await located(backend, group)) !== undefined) {
				if (Date.now() > deadline) throw new Error("the lock let go is still located");
				await Bun.sleep(100);
			}
		} finally {
			await holder.quit();
			await backend.dispose();
		}
	});

	test("is never the bridge's own lock, whatever group the bridge is in", async () => {
		const paths = tempRoot();
		mkdirSync(paths.presenceDir, { recursive: true, mode: 0o700 });
		const backend = makeBackend(paths, new AnsweringAgy({}, {}).launch);
		const own = fileLock.open(join(paths.presenceDir, "sess_hosted_001.lock"));
		try {
			expect(own.tryLock()).toBe(true);
			expect(await located(backend, await groupOf(process.pid))).toBeUndefined();
		} finally {
			own.release();
			await backend.dispose();
		}
	});

	test("cannot be told while lsof fails, and a failed listing is not kept for the next question", async () => {
		const sessionId = "sess_terminal_002";
		const listings: Listing[] = [undefined, [{ pid: 4242, pgid: 4242, sessionId }]];
		const holders = new PresenceHolders(
			"/nowhere",
			() => 0,
			async () => listings.shift(),
		);
		expect(await holders.locate(4242)).toBe("unknown");
		expect(await holders.locate(4242)).toBe(sessionId);
		expect(await holders.locate(4242)).toBe(sessionId);
		expect(listings).toEqual([]);
	});
});
