import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { catalogProbes } from "../../backends/antigravity/catalog/probe";
import { ShortJobs } from "../../backends/antigravity/jobs";
import type { AgyMcpLease } from "../../backends/antigravity/live/session-params";
import { getDefaultConfig } from "../../config/defaults";
import type { CatalogEvent, SessionRef } from "../../contract";
import type { BroskiMcpIssuer } from "../../server/bridge-mcp";
import { antigravityOptions, antigravityUsageCli } from "../../server/contract-backends";
import { AnsweringAgy } from "./answering-agy";
import { INIT_1_5_24, makeBackend, SINK, tempRoot } from "./backend-rig";
import { lockHolder } from "./lock-holder";

const INIT_NO_FORK = {
	result: {
		protocolVersion: 1,
		agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
	},
};

describe("Antigravity 1.5.24 upgrades", () => {
	test("native session/fork sets parent, rejects ForkPoint, survives restart, and keeps parent when opened", async () => {
		const paths = tempRoot();
		const sourceId = "sess_source_001";
		const forkedId = "sess_forked_002";
		const sourceRef: SessionRef = { backend: "antigravity", sessionId: sourceId };
		const forkedRef: SessionRef = { backend: "antigravity", sessionId: forkedId };
		const events: CatalogEvent[] = [];
		const agy = new AnsweringAgy(
			{},
			{
				initialize: [INIT_1_5_24],
				"session/list": [
					{ result: { sessions: [{ sessionId: sourceId, cwd: paths.cwd, updatedAt: "2026-12-04T06:00:00Z" }] } },
					{
						result: {
							sessions: [
								{ sessionId: sourceId, cwd: paths.cwd, updatedAt: "2026-12-04T06:00:00Z" },
								{ sessionId: forkedId, cwd: paths.cwd, updatedAt: "2026-12-04T06:01:00Z" },
							],
						},
					},
				],
				"session/fork": [{ result: { sessionId: forkedId } }],
				"session/close": [{ result: {} }],
			},
		);
		const backend = makeBackend(paths, agy.launch, { onCatalog: (e) => events.push(e) });
		try {
			expect(await backend.fork?.(sourceRef, { itemId: "item-1", position: "through" })).toMatchObject({
				status: "rejected",
				rejection: { code: "unsupported" },
			});
			expect(await backend.fork?.(sourceRef, undefined)).toEqual({ status: "accepted", session: forkedRef });
			expect(agy.sent(false)).toEqual(["session/list", "session/fork", "session/close"]);
			expect(events.some((e) => e.type === "session_updated" && e.summary.session.sessionId === forkedId)).toBe(true);
			const children = await backend.listSessions({ parent: sourceRef }, { limit: 10 });
			expect(children.status === "accepted" && children.page.items[0]?.parent).toEqual({
				kind: "fork",
				session: sourceRef,
			});
		} finally {
			await backend.dispose();
		}

		const restartedAgy = new AnsweringAgy(
			{ initialize: [INIT_1_5_24], "session/load": [{ result: { configOptions: [] } }] },
			{
				initialize: [INIT_1_5_24],
				"session/list": [
					{ result: { sessions: [{ sessionId: forkedId, cwd: paths.cwd, updatedAt: "2026-12-04T06:01:00Z" }] } },
				],
			},
		);
		const restarted = makeBackend(paths, restartedAgy.launch);
		try {
			const opened = await restarted.open({ kind: "existing", session: forkedRef }, SINK);
			expect(opened.status).toBe("accepted");
			const got = await restarted.getSession(forkedRef);
			expect(got.status === "accepted" && got.summary.parent).toEqual({ kind: "fork", session: sourceRef });
		} finally {
			await restarted.dispose();
		}
	});

	test("session/fork rejects unsupported when agy initialize omits sessionCapabilities.fork", async () => {
		const paths = tempRoot();
		const sourceId = "sess_old_001";
		const agy = new AnsweringAgy(
			{},
			{
				initialize: [INIT_NO_FORK],
				"session/list": [
					{ result: { sessions: [{ sessionId: sourceId, cwd: paths.cwd, updatedAt: "2026-12-04T06:00:00Z" }] } },
				],
			},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const result = await backend.fork?.({ backend: "antigravity", sessionId: sourceId }, undefined);
			expect(result).toMatchObject({ status: "rejected", rejection: { code: "unsupported" } });
		} finally {
			await backend.dispose();
		}
	});

	test("backend.delete closes idle host, invokes cleaner, emits session_removed, and refuses busy or locked sessions", async () => {
		const paths = tempRoot();
		const sessionId = "sess_del_001";
		const busyId = "sess_busy_002";
		const lockedId = "sess_locked_003";
		const ref: SessionRef = { backend: "antigravity", sessionId };
		const cleaned: string[] = [];
		const events: CatalogEvent[] = [];
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_24],
				"session/new": [{ result: { sessionId } }, { result: { sessionId: busyId } }],
				"session/close": [{ result: {} }],
			},
			{ initialize: [INIT_1_5_24], "session/list": [{ result: { sessions: [] } }] },
		);
		const backend = makeBackend(paths, agy.launch, {
			cleanConversation: async (id) => {
				cleaned.push(id);
				return { ok: true };
			},
			onCatalog: (e) => events.push(e),
		});
		try {
			const idle = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (idle.status !== "accepted") throw new Error("expected open");
			expect(await backend.delete?.(ref)).toEqual({ status: "accepted" });
			expect(cleaned).toEqual([sessionId]);
			expect(events).toContainEqual({ type: "session_removed", session: ref });
			expect(await backend.getSession(ref)).toMatchObject({ status: "rejected", rejection: { code: "not_found" } });

			const busy = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (busy.status !== "accepted") throw new Error("expected busy open");
			await busy.session.control?.prompt({
				clientRequestId: crypto.randomUUID(),
				mode: "start",
				text: "working",
				attachments: [],
			});
			expect(await backend.delete?.({ backend: "antigravity", sessionId: busyId })).toMatchObject({
				status: "rejected",
				rejection: { code: "busy" },
			});

			mkdirSync(paths.presenceDir, { recursive: true });
			const holder = await lockHolder(join(paths.presenceDir, `${lockedId}.lock`));
			try {
				expect(await backend.delete?.({ backend: "antigravity", sessionId: lockedId })).toMatchObject({
					status: "rejected",
					rejection: { code: "busy" },
				});
				expect(cleaned).toEqual([sessionId]);
			} finally {
				await holder.quit();
			}
		} finally {
			await backend.dispose();
		}
	});

	test("sends _meta.antigravity.systemPrompt.append and the stdio broski server on session/new, and rebinds and releases its lease", async () => {
		const paths = tempRoot();
		const sessionId = "sess_mcp_001";
		const rebound: string[] = [];
		let released = 0;
		const server = {
			name: "broski",
			command: "/opt/broski/broski-bridge",
			args: ["__mcp-relay"],
			env: [{ name: "BROSKI_MCP_TOKEN", value: "tok_123" }],
		};
		const agy = new AnsweringAgy(
			{ initialize: [INIT_1_5_24], "session/new": [{ result: { sessionId } }], "session/close": [{ result: {} }] },
			{},
		);
		const backend = makeBackend(paths, agy.launch, {
			appendSystemPrompt: "Write for a phone.",
			mcpServer: (): AgyMcpLease => ({
				server,
				rebind: (id) => rebound.push(id),
				release: () => {
					released += 1;
				},
			}),
		});
		try {
			const opened = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (opened.status !== "accepted") throw new Error("expected open");
			expect(agy.written[0]?.params).toEqual({
				cwd: paths.cwd,
				mcpServers: [server],
				_meta: { antigravity: { systemPrompt: { append: "Write for a phone." } } },
			});
			expect(rebound).toEqual([sessionId]);
		} finally {
			await backend.dispose();
		}
		expect(released).toBe(1);
	});

	test("recycles idle front on binary auto-update error, spares active hosts, and cleans up probe sessions", async () => {
		const paths = tempRoot();
		const cleaned: string[] = [];
		let stamp = "v1";
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_24, INIT_1_5_24],
				"session/new": [
					{ error: { code: -32603, message: "fork/exec /bin/agy.bin.123.old: no such file or directory" } },
					{ result: { sessionId: "sess_after_update" } },
					{ error: { code: -32603, message: "fork/exec /bin/agy.bin.456.old: no such file or directory" } },
				],
			},
			{
				initialize: [INIT_1_5_24],
				"session/new": [
					{
						result: { sessionId: "sess_probe_001" },
						updates: [
							{
								sessionId: "sess_probe_001",
								update: { sessionUpdate: "available_commands_update", availableCommands: [] },
							},
						],
					},
				],
				"session/close": [{ result: {} }],
			},
		);
		const jobs = new ShortJobs(
			agy.launch,
			{ name: "broski", version: "0.0.0-test" },
			() => undefined,
			async () => stamp,
		);
		try {
			await catalogProbes(jobs, (id) => cleaned.push(id)).catalog(paths.cwd);
			expect(cleaned).toEqual(["sess_probe_001"]);
		} finally {
			await jobs.dispose();
		}

		const backend = makeBackend(paths, agy.launch, { stamp: async () => stamp });
		try {
			stamp = "v2";
			const first = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			expect(first.status === "accepted" && first.session.session.sessionId).toBe("sess_after_update");
			const second = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			expect(second).toMatchObject({ status: "rejected", rejection: { code: "backend_error" } });
			expect(agy.sent(true)).toEqual(["session/new", "session/new", "session/new"]);
		} finally {
			await backend.dispose();
		}
	});

	test("the production wiring runs agy with the bridge's environment alone and offers broski_notify as a stdio server", () => {
		const env = { PATH: "/usr/bin:/bin", HOME: "/Users/me" };
		const issuer: BroskiMcpIssuer = {
			endpoint: () => ({ url: "https://127.0.0.1:18274/mcp", caCertPath: "/Users/me/.broski/tls/server.cert.pem" }),
			issue: () => ({
				url: "https://127.0.0.1:18274/mcp",
				caCertPath: "/Users/me/.broski/tls/server.cert.pem",
				token: "a".repeat(64),
				tools: ["notify"],
				rebind: () => undefined,
				revoke: () => undefined,
			}),
		};
		const options = antigravityOptions(
			getDefaultConfig(),
			env,
			() => undefined,
			() => undefined,
			issuer,
		);
		expect(options.install.env).toEqual(env);
		expect(options.mcpServer?.("s1")?.server).toEqual({
			name: "broski",
			command: process.execPath,
			args: [Bun.main, "__mcp-relay"],
			env: [
				{ name: "BROSKI_MCP_URL", value: "https://127.0.0.1:18274/mcp" },
				{ name: "BROSKI_MCP_TOKEN", value: "a".repeat(64) },
				{ name: "BROSKI_MCP_CA", value: "/Users/me/.broski/tls/server.cert.pem" },
			],
		});
	});

	test("samples agy usage only for a person who chose Antigravity or used it through the bridge", () => {
		const config = getDefaultConfig();
		const chosen = {
			...config,
			agents: { ...config.agents, antigravity: true },
			antigravity: { cliPath: process.execPath },
		};
		const unchosen = { ...chosen, agents: { ...chosen.agents, antigravity: false } };
		let used = false;
		expect(antigravityUsageCli(chosen, () => used)()).toBe(process.execPath);
		const sampled = antigravityUsageCli(unchosen, () => used);
		expect(sampled()).toBeUndefined();
		used = true;
		expect(sampled()).toBe(process.execPath);
	});
});
