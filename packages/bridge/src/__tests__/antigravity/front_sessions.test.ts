/**
 * Sessions on the live front, through the production backend over `AnsweringAgy`: a hosted session forked on the front
 * that holds it, what the front's own answers say of the sign-in, the asks agy sends again as the front loads a
 * session, the mode agy changes itself, commands announced again unchanged, and the empty conversation of a new session
 * whose settings agy refused, and deleting a conversation agy no longer has. Records not taken from a recording are
 * ACP's documented ones, each named where it is used.
 */

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigOption } from "../../backends/antigravity/acp/frames";
import { cleanConversation } from "../../backends/antigravity/cli-ops";
import type { AgyCli } from "../../backends/antigravity/install";
import type { CatalogEvent, SessionRef, SinkRecord } from "../../contract";
import { AnsweringAgy } from "./answering-agy";
import { INIT_1_5_30, makeBackend, SINK, tempRoot, versionOnlyAgy } from "./backend-rig";

const SESSION = "sess_abc123def456";

/** protocol/v1/session-config-options, "Initial State" */
const OPTIONS: ConfigOption[] = [
	{
		id: "mode",
		name: "Session Mode",
		category: "mode",
		type: "select",
		currentValue: "ask",
		options: [
			{ value: "ask", name: "Ask" },
			{ value: "code", name: "Code" },
		],
	},
];

/** protocol/v1/tool-calls, "Requesting permission" */
const PERMISSION = {
	method: "session/request_permission",
	params: {
		sessionId: SESSION,
		toolCall: { toolCallId: "call_001" },
		options: [
			{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
			{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
		],
	},
};

const LISTED = { result: { sessions: [{ sessionId: SESSION, cwd: "/", updatedAt: "2026-12-04T06:00:00Z" }] } };

function prompt(text: string) {
	return { clientRequestId: crypto.randomUUID(), mode: "start" as const, text, attachments: [] };
}

function recording(): { readonly records: SinkRecord[]; readonly emit: (record: SinkRecord) => void } {
	const records: SinkRecord[] = [];
	return { records, emit: (record) => records.push(record) };
}

describe("a session the bridge hosts on the live front", () => {
	test("forks on the front that holds it, the fork closed there, and is refused busy while a turn runs", async () => {
		const paths = tempRoot();
		const forked = "sess_forked_002";
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/new": [{ result: { sessionId: SESSION } }],
				"session/fork": [{ result: { sessionId: forked } }],
				"session/close": [{ result: {} }, { result: {} }],
			},
			{},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const opened = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (opened.status !== "accepted") throw new Error("expected open");
			const ref: SessionRef = { backend: "antigravity", sessionId: SESSION };
			expect(await backend.fork?.(ref, undefined)).toEqual({
				status: "accepted",
				session: { backend: "antigravity", sessionId: forked },
			});
			expect(agy.sent(true)).toEqual(["session/new", "session/fork", "session/close"]);
			expect(agy.written.find((record) => record.method === "session/fork")?.params).toEqual({
				sessionId: SESSION,
				cwd: paths.cwd,
				mcpServers: [],
			});
			expect(agy.written.at(-1)?.params).toEqual({ sessionId: forked });
			await opened.session.control?.prompt(prompt("working"));
			expect(await backend.fork?.(ref, undefined)).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
			expect(agy.sent(true)).toEqual(["session/new", "session/fork", "session/close", "session/prompt"]);
			expect(agy.sent(false)).toEqual([]);
		} finally {
			await backend.dispose();
		}
	});

	test("a mode agy changed itself is the session's, so choosing the old one again is sent to agy", async () => {
		const paths = tempRoot();
		const toCode = { sessionId: SESSION, update: { sessionUpdate: "current_mode_update", currentModeId: "code" } };
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/new": [{ result: { sessionId: SESSION, configOptions: OPTIONS } }],
				"session/prompt": [{ result: { stopReason: "end_turn" }, updates: [toCode] }],
				"session/set_config_option": [{ result: { configOptions: OPTIONS } }],
			},
			{},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const opened = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (opened.status !== "accepted" || opened.session.control === undefined) throw new Error("expected open");
			await opened.session.control.prompt(prompt("switch to code"));
			await Bun.sleep(10);
			expect(opened.session.snapshot().modes).toEqual([{ axis: "mode", value: "code" }]);
			expect(await opened.session.control.setMode("mode", "ask")).toEqual({ status: "accepted" });
			expect(agy.written.at(-1)).toMatchObject({
				method: "session/set_config_option",
				params: { sessionId: SESSION, configId: "mode", value: "ask" },
			});
			expect(opened.session.snapshot().modes).toEqual([{ axis: "mode", value: "ask" }]);
		} finally {
			await backend.dispose();
		}
	});

	test("commands agy announces again unchanged invalidate nothing; a changed list does", async () => {
		const paths = tempRoot();
		const events: CatalogEvent[] = [];
		const announce = (names: string[]) => ({
			sessionId: SESSION,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: names.map((name) => ({ name, description: name })),
			},
		});
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/new": [{ result: { sessionId: SESSION }, updates: [announce(["compact"])] }],
				"session/prompt": [
					{ result: { stopReason: "end_turn" }, updates: [announce(["compact"])] },
					{ result: { stopReason: "end_turn" }, updates: [announce(["compact", "plan"])] },
				],
			},
			{},
		);
		const backend = makeBackend(paths, agy.launch, { onCatalog: (event) => events.push(event) });
		const commandsDropped = () =>
			events.filter((event) => event.type === "catalog_invalidated" && event.scope === "commands").length;
		try {
			const opened = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			if (opened.status !== "accepted" || opened.session.control === undefined) throw new Error("expected open");
			expect(commandsDropped()).toBe(1);
			await opened.session.control.prompt(prompt("one"));
			await Bun.sleep(10);
			expect(commandsDropped()).toBe(1);
			await opened.session.control.prompt(prompt("two"));
			await Bun.sleep(10);
			expect(commandsDropped()).toBe(2);
		} finally {
			await backend.dispose();
		}
	});
});

describe("the live front's own answers", () => {
	test("say whether agy is signed in, and name the plan, with no catalog probe", async () => {
		const paths = tempRoot();
		const plans: string[] = [];
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/new": [
					{ error: { code: -32000, message: "Authentication required" } },
					{ result: { sessionId: SESSION, _meta: { antigravity: { tier: { name: "Plus", id: "plus" } } } } },
				],
			},
			{},
		);
		const cli = versionOnlyAgy(paths.root);
		const backend = makeBackend(paths, agy.launch, { cli, planSeen: (plan) => plans.push(plan) });
		try {
			const refused = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			expect(refused).toMatchObject({ status: "rejected", rejection: { code: "auth" } });
			expect(await backend.status()).toMatchObject({ auth: "signed_out", usable: false });
			const opened = await backend.open({ kind: "new", options: { cwd: paths.cwd } }, SINK);
			expect(opened.status).toBe("accepted");
			expect(await backend.status()).toMatchObject({ auth: "signed_in", usable: true });
			expect(plans).toEqual(["Plus"]);
			expect(agy.sent(false)).toEqual([]);
		} finally {
			await backend.dispose();
		}
	});

	test("an ask agy sends again as the front loads a session is the host's to raise and answer", async () => {
		const paths = tempRoot();
		const agy = new AnsweringAgy(
			{ initialize: [INIT_1_5_30], "session/load": [{ result: {}, requests: [PERMISSION] }] },
			{ initialize: [INIT_1_5_30], "session/list": [LISTED] },
		);
		const backend = makeBackend(paths, agy.launch);
		const sink = recording();
		try {
			const opened = await backend.open(
				{ kind: "existing", session: { backend: "antigravity", sessionId: SESSION } },
				sink,
			);
			if (opened.status !== "accepted" || opened.session.control === undefined) throw new Error("expected open");
			const [ask] = opened.snapshot.interactions;
			expect(ask?.request.kind).toBe("tool_permission");
			expect(agy.replies).toEqual([]);
			const reply = { kind: "tool_permission" as const, optionId: "allow-once", grantIds: [] };
			const answered = await opened.session.control.answer({ interactionId: ask?.id ?? "", reply });
			expect(answered).toEqual({ status: "accepted" });
			await Bun.sleep(10);
			expect(agy.replies).toEqual([
				{ jsonrpc: "2.0", id: "agy-1-0", result: { outcome: { outcome: "selected", optionId: "allow-once" } } },
			]);
		} finally {
			await backend.dispose();
		}
	});
});

describe("a new session agy made that the bridge does not keep", () => {
	test("one whose setting agy refused is closed, and its empty conversation deleted", async () => {
		const paths = tempRoot();
		const cleaned: string[] = [];
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/new": [{ result: { sessionId: SESSION, configOptions: OPTIONS } }],
				"session/set_config_option": [{ error: { code: -32602, message: "Invalid params" } }],
				"session/close": [{ result: {} }],
			},
			{},
		);
		const backend = makeBackend(paths, agy.launch, {
			cleanConversation: async (id) => {
				cleaned.push(id);
				return { ok: true };
			},
		});
		try {
			const options = { cwd: paths.cwd, modes: [{ axis: "mode", value: "code" }] };
			const refused = await backend.open({ kind: "new", options }, SINK);
			expect(refused).toMatchObject({ status: "rejected", rejection: { code: "backend_error" } });
			expect(agy.sent(true)).toEqual(["session/new", "session/set_config_option", "session/close"]);
			expect(cleaned).toEqual([SESSION]);
		} finally {
			await backend.dispose();
		}
	});
});

describe("agy conversations clean", () => {
	/** A stand-in `agy` writing `stderr` and exiting `code`, as agy 1.5.24 does for an id it has no conversation of. */
	function cleaning(root: string, stderr: string, code: number): AgyCli {
		const path = join(root, `agy-${code}`);
		writeFileSync(path, `#!/bin/sh\necho '${stderr}' >&2\nexit ${code}\n`, { mode: 0o755 });
		return { found: true, path };
	}

	test("a conversation agy says it does not have is deleted already; any other failure is agy's words", async () => {
		const { root } = tempRoot();
		const gone = cleaning(root, `Error: conversation "${SESSION}" not found`, 1);
		expect(await cleanConversation(gone, {}, SESSION)).toEqual({ ok: true });
		expect(await cleanConversation(gone, {}, "sess_other")).toEqual({
			ok: false,
			message: `Error: conversation "${SESSION}" not found`,
		});
		const failed = cleaning(root, "Error: database is locked", 1);
		expect(await cleanConversation(failed, {}, SESSION)).toEqual({ ok: false, message: "Error: database is locked" });
	});
});

describe("missing sessions on load and fork", () => {
	test("only ACP -32002 maps to not_found; another error saying 'not found' stays backend_error", async () => {
		const paths = tempRoot();
		const ref: SessionRef = { backend: "antigravity", sessionId: SESSION };
		const agy = new AnsweringAgy(
			{
				initialize: [INIT_1_5_30],
				"session/load": [
					{ error: { code: -32603, message: "model not found in catalog" } },
					{ error: { code: -32002, message: `Session not found: ${SESSION}` } },
				],
			},
			{
				initialize: [INIT_1_5_30],
				"session/list": [LISTED],
				"session/fork": [
					{ error: { code: -32603, message: "parent workspace not found" } },
					{ error: { code: -32002, message: `Session not found: ${SESSION}` } },
				],
			},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			expect(await backend.open({ kind: "existing", session: ref }, SINK)).toMatchObject({
				status: "rejected",
				rejection: { code: "backend_error" },
			});
			expect(await backend.open({ kind: "existing", session: ref }, SINK)).toMatchObject({
				status: "rejected",
				rejection: { code: "not_found" },
			});
			expect(await backend.fork?.(ref, undefined)).toMatchObject({
				status: "rejected",
				rejection: { code: "backend_error" },
			});
			expect(await backend.fork?.(ref, undefined)).toMatchObject({
				status: "rejected",
				rejection: { code: "not_found" },
			});
		} finally {
			await backend.dispose();
		}
	});
});
