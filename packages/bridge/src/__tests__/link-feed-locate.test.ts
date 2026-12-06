/**
 * The daemon's `link_locate` through the real link socket, the real feed and the real core to an adapter's `locate`:
 * the session the backend recognises comes back in `link_locate_result`, nothing when none does, and `unknown` when it
 * could not tell (what a broken adapter costs is `core_locate.test.ts`'s).
 */

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { AgentBackend, Located, SessionRef, TerminalFacts } from "../contract";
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

async function start(locate: (facts: TerminalFacts) => Promise<Located>): Promise<UnixWsClient> {
	resetLinkFeed();
	rig = await startCoreBridge({ adapt: (backend): AgentBackend => ({ ...backend, locate }) });
	feed = await openFeed(rig.socketPath);
	return feed;
}

async function ask(client: UnixWsClient, request: string, frame: Record<string, unknown>): Promise<LinkFrame> {
	client.send({ type: "link_locate", request, ...frame });
	return client.waitForWhere(
		(answer) => answer.type === "link_locate_result" && answer.request === request,
		"link_locate_result",
	);
}

describe("link_locate", () => {
	test("answers the session the backend recognises the group as, none for another, and unknown when it cannot tell", async () => {
		const asked: TerminalFacts[] = [];
		const session: SessionRef = { backend: "pi", sessionId: "s-terminal" };
		const client = await start(async (facts) => {
			asked.push(facts);
			if (facts.group === 6666) return "unknown";
			return facts.group === 4242 ? session : undefined;
		});
		const found = await ask(client, "l-1", { group: 4242, cwd: "/Users/me/src", agent: "pi" });
		expect(found).toEqual({ type: "link_locate_result", request: "l-1", session });
		expect(asked).toEqual([{ group: 4242, cwd: "/Users/me/src", agent: "pi" }]);
		expect(await ask(client, "l-2", { group: 5555 })).toEqual({ type: "link_locate_result", request: "l-2" });
		expect(await ask(client, "l-3", { group: 6666 })).toEqual({
			type: "link_locate_result",
			request: "l-3",
			unknown: true,
		});
	});

	test("a frame that is no question is not answered", async () => {
		const client = await start(async () => ({ backend: "pi", sessionId: "s" }));
		client.send({ type: "link_locate", request: "l-1", group: -3 });
		client.send({ type: "link_locate", request: "l-2", group: 1.5 });
		client.send({ type: "link_locate", request: "l-4", pid: 4242 });
		client.send({ type: "link_locate", group: 4242 });
		const answered = await ask(client, "l-3", { group: 4242 });
		expect(answered.session).toEqual({ backend: "pi", sessionId: "s" });
		expect(client.frames().filter((frame) => frame.type === "link_locate_result")).toHaveLength(1);
	});
});
