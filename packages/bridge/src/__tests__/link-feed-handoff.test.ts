/**
 * The daemon's `link_handoff` through the real link socket, the real feed and the real core to an adapter's `handoff`:
 * how a terminal resumes the session comes back in `link_handoff_result`, or why the bridge kept it, in the four words
 * the daemon reads (what the core refuses before asking the adapter is `core_handoff.test.ts`'s).
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { AgentBackend, HandoffOffer, Rejected, SessionRef } from "../contract";
import { resetLinkFeed } from "../server/link-feed/feed";
import { E2E_TEST_TIMEOUT_MS } from "./e2e/harness";
import { type CoreBridge, removeRoot, startCoreBridge } from "./helpers/core-bridge";
import { openFeed } from "./link/feed-client";
import type { LinkFrame, UnixWsClient } from "./link/unix-ws";

setDefaultTimeout(E2E_TEST_TIMEOUT_MS);

let rig: CoreBridge | undefined;
let feed: UnixWsClient | undefined;

afterEach(async () => {
	feed?.close();
	await rig?.stop();
	if (rig) removeRoot(rig.root);
	rig = undefined;
	feed = undefined;
});

const rejected = (code: "busy" | "not_found" | "backend_error"): Rejected => ({
	status: "rejected",
	rejection: { code, message: code },
});

const offer = (cwd: string, argv: string[]): HandoffOffer => ({
	status: "accepted",
	resume: { cwd, argv },
	release: async () => ({ status: "accepted" }),
});

async function start(handoff: (session: SessionRef) => Promise<HandoffOffer | Rejected>): Promise<UnixWsClient> {
	resetLinkFeed();
	rig = await startCoreBridge({ adapt: (backend): AgentBackend => ({ ...backend, handoff }) });
	feed = await openFeed(rig.socketPath);
	return feed;
}

async function ask(client: UnixWsClient, request: string, session: string): Promise<LinkFrame> {
	client.send({ type: "link_handoff", request, backend: "pi", session });
	return client.waitForWhere(
		(answer) => answer.type === "link_handoff_result" && answer.request === request,
		"link_handoff_result",
	);
}

describe("link_handoff", () => {
	test("answers how a terminal resumes the session, or why the bridge kept it", async () => {
		const asked: SessionRef[] = [];
		const client = await start(async (session) => {
			asked.push(session);
			if (session.sessionId === "s-busy") return rejected("busy");
			if (session.sessionId === "s-gone") return rejected("not_found");
			if (session.sessionId === "s-slow") return rejected("backend_error");
			return offer("/Users/me/src", ["/usr/local/bin/pi", "--session", "s-1"]);
		});
		expect(await ask(client, "h-1", "s-1")).toEqual({
			type: "link_handoff_result",
			request: "h-1",
			cwd: "/Users/me/src",
			argv: ["/usr/local/bin/pi", "--session", "s-1"],
		});
		expect(asked).toEqual([{ backend: "pi", sessionId: "s-1" }]);
		expect((await ask(client, "h-2", "s-busy")).error).toBe("busy");
		expect((await ask(client, "h-3", "s-gone")).error).toBe("not_found");
		expect((await ask(client, "h-4", "s-slow")).error).toBe("failed");
	});

	test("a frame that is no request is not answered", async () => {
		const client = await start(async () => offer("/", ["pi"]));
		client.send({ type: "link_handoff", request: "h-1", backend: "pi" });
		client.send({ type: "link_handoff", backend: "pi", session: "s" });
		client.send({ type: "link_handoff", request: "h-2", backend: "Not A Backend!", session: "s" });
		const answered = await ask(client, "h-3", "s");
		expect(answered.cwd).toBe("/");
		expect(client.frames().filter((frame) => frame.type === "link_handoff_result")).toHaveLength(1);
	});
});
