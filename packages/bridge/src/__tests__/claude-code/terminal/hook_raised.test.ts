/**
 * Which terminal asks reach the phone: only a session a person sits at in a terminal, by the CLI's register, and only a
 * question the phone can show; a raised ask makes the session read as written while it is pending.
 */

import { describe, expect, test } from "bun:test";
import { ask, body, holds, pendingInteraction, receiver, rig, sessionId, terminal, useHookWorld } from "./hook-world";

useHookWorld();

describe("which terminal asks are raised", () => {
	test("a session the bridge hosts, claude -p's, an SDK app's, and questions the phone cannot show, are not raised", async () => {
		const hook = receiver();
		rig.hosted.add(sessionId);
		expect(await body(hook.handle(ask()))).toEqual({});
		rig.hosted.delete(sessionId);
		for (const entrypoint of ["sdk-cli", "sdk-ts"]) {
			await terminal.write({ entrypoint, status: "busy" });
			expect(await body(hook.handle(ask()))).toEqual({});
		}
		await terminal.write({ status: "busy" });
		const unshowable = ask({ tool_name: "AskUserQuestion", tool_input: { questions: "which?" } });
		expect(await body(hook.handle(unshowable))).toEqual({});
		expect(holds).toEqual([]);
		expect(rig.records).toEqual([]);
	});

	test("while an ask is pending the session reads as written, and when it ends it reads by the register again", async () => {
		const hook = receiver();
		const gone = new AbortController();
		const response = hook.handle(ask({}, gone.signal));
		await pendingInteraction();
		expect(await rig.watch.writing(sessionId)).toBe(true);
		gone.abort();
		await response;
		await rig.watch.dispose();
		expect(await rig.watch.writing(sessionId)).toBe(false);
	});

	test("a session no process in the register holds is not raised", async () => {
		const hook = receiver();
		const missing = crypto.randomUUID();
		expect(await body(hook.handle(ask({ session_id: missing })))).toEqual({});
		expect(rig.records).toEqual([]);
	});

	test("finishExited withdraws open asks without shutting the desk if watching goes on", async () => {
		const hook = receiver();
		const first = hook.handle(ask());
		await pendingInteraction();
		await rig.watch.finishExited(sessionId);
		expect(await body(first)).toEqual({});
		const second = hook.handle(ask());
		const raised = await pendingInteraction();
		expect(raised.id).toBeTruthy();
		await rig.watch.dispose();
		expect(await body(second)).toEqual({});
	});
});
