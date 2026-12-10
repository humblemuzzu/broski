/**
 * `broski_notify` as Antigravity is given it: the stdio entry `antigravityMcp` hands `session/new`, started as agy
 * starts a stdio MCP server (its command, its arguments, its environment), relaying to the bridge's MCP server on a
 * real loopback TLS listener whose certificate no system store trusts. Its tool keeps `antigravity/alwaysLoad` through
 * the relay, since agy 1.5.26 otherwise loads a client's MCP tools lazily behind `call_mcp_tool`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ActionResult, SessionRef } from "../contract";
import type { ExternalNoticeSpec, McpBridgeSink } from "../mcp";
import { MCP_RELAY_SUBCOMMAND } from "../mcp/relay-names";
import { antigravityMcp } from "../server/antigravity-mcp";
import { createBridgeMcp } from "../server/bridge-mcp";
import { serveLoopback } from "../server/loopback-listener";
import { makeBridgeCert } from "./claude-code/terminal/tls";

const ENTRY = join(import.meta.dir, "..", "index.ts");
const stops: Array<() => void> = [];

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

interface Noticed {
	readonly session: SessionRef;
	readonly notice: ExternalNoticeSpec;
}

async function listening() {
	const cert = await makeBridgeCert();
	const noticed: Noticed[] = [];
	const sink: McpBridgeSink = {
		raiseExternalInteraction: () => Promise.resolve({ kind: "ended", reason: "withdrawn" }),
		emitExternalNotice: async (session, notice): Promise<ActionResult> => {
			noticed.push({ session, notice });
			return { status: "accepted" };
		},
	};
	const mcp = createBridgeMcp({ version: "0.0.0-relay", notify: true });
	mcp.connect(sink);
	const server = serveLoopback({
		port: 0,
		tls: { keyPath: cert.keyPath, certPath: cert.certPath },
		fetch: (request) => mcp.handle(request),
		websocket: { message: () => undefined },
	});
	mcp.listen(server.port ?? 0, cert.certPath);
	stops.push(() => {
		server.stop(true);
		cert.cleanup();
	});
	const servers = antigravityMcp(mcp.issuer("antigravity"), [process.execPath, ENTRY, MCP_RELAY_SUBCOMMAND]);
	return { cert, noticed, servers };
}

/** The relay started as agy starts a stdio server, with nothing of the test's environment but `PATH`. */
function started(server: {
	command: string;
	args: readonly string[];
	env: ReadonlyArray<{ name: string; value: string }>;
}) {
	const env = Object.fromEntries([
		["PATH", process.env.PATH ?? ""],
		...server.env.map(({ name, value }) => [name, value]),
	]);
	const child = Bun.spawn([server.command, ...server.args], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
	stops.push(() => child.kill());
	const lines = linesOf(child.stdout);
	return {
		child,
		send: (message: unknown) => {
			child.stdin.write(`${JSON.stringify(message)}\n`);
			child.stdin.flush();
		},
		next: async () => JSON.parse((await lines.next()).value ?? "null"),
	};
}

async function* linesOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffered = "";
	for await (const chunk of stream) {
		buffered += decoder.decode(chunk, { stream: true });
		for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
			yield buffered.slice(0, newline);
			buffered = buffered.slice(newline + 1);
		}
	}
}

function call(id: number, name: string, args: unknown) {
	return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

describe("the stdio MCP relay Antigravity starts", () => {
	test("is a stdio entry whose token and endpoint travel in its environment, never its arguments", async () => {
		const { cert, servers } = await listening();
		const lease = servers("pending");
		if (lease === undefined) throw new Error("no lease once the listener is bound");
		const { server } = lease;
		expect(server).toMatchObject({ name: "broski", command: process.execPath, args: [ENTRY, MCP_RELAY_SUBCOMMAND] });
		expect(Object.keys(server).sort()).toEqual(["args", "command", "env", "name"]);
		expect(server.env.map((variable) => variable.name)).toEqual([
			"BROSKI_MCP_URL",
			"BROSKI_MCP_TOKEN",
			"BROSKI_MCP_CA",
		]);
		expect(server.env.find((variable) => variable.name === "BROSKI_MCP_CA")?.value).toBe(cert.certPath);
		const token = server.env.find((variable) => variable.name === "BROSKI_MCP_TOKEN")?.value ?? "";
		expect(token).toMatch(/^[0-9a-f]{64}$/);
		expect(server.args.join(" ")).not.toContain(token);
		lease.release();
	});

	test("initializes, lists broski_notify alone and delivers a notice to the session the lease was rebound to", async () => {
		const { noticed, servers } = await listening();
		const lease = servers("pending");
		if (lease === undefined) throw new Error("no lease once the listener is bound");
		lease.rebind("sess-relay-1");
		const relay = started(lease.server);
		relay.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy", version: "1" } },
		});
		expect(await relay.next()).toMatchObject({ id: 1, result: { serverInfo: { name: "broski" } } });
		relay.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		relay.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
		const listed = await relay.next();
		expect(listed.id).toBe(2);
		expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["broski_notify"]);
		expect(listed.result.tools[0]._meta).toEqual({ "anthropic/alwaysLoad": true, "antigravity/alwaysLoad": true });
		relay.send(call(3, "broski_notify", { title: "Tests pass", body: "All 12." }));
		expect(await relay.next()).toMatchObject({ id: 3, result: { isError: false, structuredContent: { sent: true } } });
		expect(noticed).toEqual([
			{
				session: { backend: "antigravity", sessionId: "sess-relay-1" },
				notice: expect.objectContaining({ text: "Tests pass\nAll 12." }),
			},
		]);
		relay.child.stdin.end();
		expect(await relay.child.exited).toBe(0);
	});

	test("answers a call with an error once the token is revoked, says why on stderr and exits 1", async () => {
		const { noticed, servers } = await listening();
		const lease = servers("sess-relay-2");
		if (lease === undefined) throw new Error("no lease once the listener is bound");
		const relay = started(lease.server);
		lease.release();
		relay.send(call(7, "broski_notify", { title: "After" }));
		expect(await relay.next()).toMatchObject({ id: 7, error: { code: -32603 } });
		expect(await relay.child.exited).toBe(1);
		expect(await new Response(relay.child.stderr).text()).toContain("no longer accepts this session's token");
		expect(noticed).toEqual([]);
	});
});
