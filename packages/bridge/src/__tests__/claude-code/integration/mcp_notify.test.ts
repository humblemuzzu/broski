/**
 * The real CLI with the bridge's MCP server in its options: it connects over HTTP with the session's token, lists
 * only `broski_notify` to the model, and runs it without a permission ask, while `AskUserQuestion` and
 * `ExitPlanMode` stay Claude Code's own. Where the organization's managed settings set `disableSideloadFlags`, which
 * would refuse such a launch, sessions start without it and the status says so, also when the policy came after the
 * settings were read and the CLI refused a launch for it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Settings } from "@anthropic-ai/claude-agent-sdk";
import type { BridgeMcpServers } from "../../../backends/claude-code/services";
import { CatalogRecorder, Rig } from "../../../contract/testing/conformance-harness";
import { McpRig } from "../../helpers/mcp-rig";
import { ClaudeCodeConformanceDriver } from "../conformance/driver";
import { ClaudeWorld } from "../conformance/world";
import { CLI_TEST_MS } from "./rig";

const WAIT_MS = 20_000;

let mcp: McpRig;
let world: ClaudeWorld;
let rig: Rig;

function leases(rig: McpRig): BridgeMcpServers {
	return (sessionId) => {
		const session = { backend: "claude-code", sessionId };
		const credential = rig.registry.issue({ session, tools: { ask: false, plan: false, notify: true } });
		return {
			server: { name: "broski", url: rig.url, token: credential.token },
			rebind: (next) => credential.rebind({ ...session, sessionId: next }),
			release: credential.revoke,
		};
	};
}

beforeAll(async () => {
	mcp = new McpRig();
	const catalog = new CatalogRecorder(WAIT_MS);
	world = await ClaudeWorld.create({ catalog }, undefined, { mcpServer: leases(mcp) });
	rig = new Rig(world.backend, new ClaudeCodeConformanceDriver(world, WAIT_MS), catalog, WAIT_MS);
});

afterAll(async () => {
	await rig.backend.dispose();
	const leftLive = mcp.registry.size;
	const escapes = world.escapes();
	await world.dispose();
	mcp.stop();
	expect(escapes).toEqual([]);
	expect(leftLive).toBe(0);
});

function toolNames(body: unknown): string[] {
	const tools = typeof body === "object" && body !== null ? Reflect.get(body, "tools") : undefined;
	return Array.isArray(tools) ? tools.map((tool) => String(Reflect.get(tool, "name"))) : [];
}

describe("broski_notify in Claude Code", () => {
	test(
		"reaches the bridge for this session, unasked, and is the only Broski tool the model sees",
		async () => {
			const live = await rig.openNew();
			const notify = { name: "mcp__broski__broski_notify", args: { title: "Build done", urgency: "high" } };
			world.router.script(live.ref.sessionId, [{ toolCalls: [notify] }, { text: ["Sent."] }]);

			expect((await live.run("Tell my phone the build is done.")).outcome.kind).toBe("completed");
			expect(mcp.sink.notices).toEqual([
				{ session: live.ref, notice: { level: "info", text: "Build done", urgent: true } },
			]);
			expect(live.events().filter((event) => event.type === "interaction_requested")).toEqual([]);
			const finished = live.events().find((event) => event.type === "tool_finished");
			expect(finished?.type === "tool_finished" && finished.outcome).toBe("completed");

			const seen = toolNames(world.router.requests(live.ref.sessionId)[0]?.body);
			expect(seen).toContain("mcp__broski__broski_notify");
			expect(seen).toContain("AskUserQuestion");
			expect(seen.filter((name) => name.startsWith("mcp__broski__"))).toEqual(["mcp__broski__broski_notify"]);
		},
		CLI_TEST_MS,
	);
});

const SIDELOAD_ISSUE = expect.stringContaining("disableSideloadFlags");

/** A world whose organization's policy is `policy`, changed by the test as an MDM profile would change it. */
async function policedWorld(policy: Settings, run: (world: ClaudeWorld, rig: Rig, mcp: McpRig) => Promise<void>) {
	const blocked = new McpRig();
	const catalog = new CatalogRecorder(WAIT_MS);
	const policed = await ClaudeWorld.create({ catalog }, undefined, { mcpServer: leases(blocked) }, policy);
	try {
		await run(
			policed,
			new Rig(policed.backend, new ClaudeCodeConformanceDriver(policed, WAIT_MS), catalog, WAIT_MS),
			blocked,
		);
	} finally {
		await policed.backend.dispose();
		const escapes = policed.escapes();
		await policed.dispose();
		blocked.stop();
		expect(escapes).toEqual([]);
	}
}

async function runsWithoutBroski(world: ClaudeWorld, rig: Rig, mcp: McpRig): Promise<void> {
	const live = await rig.openNew();
	world.router.script(live.ref.sessionId, [{ text: ["Hello."] }]);
	expect((await live.run("hello")).outcome.kind).toBe("completed");
	expect(mcp.registry.size).toBe(0);
	const seen = toolNames(world.router.requests(live.ref.sessionId)[0]?.body);
	expect(seen.filter((name) => name.startsWith("mcp__broski__"))).toEqual([]);
	const status = await world.backend.status();
	expect(status.usable).toBe(true);
	expect(status.issues.map((issue) => issue.message)).toContainEqual(SIDELOAD_ISSUE);
}

describe("broski_notify under managed settings that set disableSideloadFlags", () => {
	test(
		"is left out, so the session starts and runs, and the status says why",
		() => policedWorld({ disableSideloadFlags: true }, runsWithoutBroski),
		CLI_TEST_MS,
	);

	test(
		"set after the settings were read, refuses the launch that brings it once, and the session starts without it",
		() => {
			const policy: Settings = {};
			return policedWorld(policy, async (world, rig, mcp) => {
				const before = await world.backend.status();
				expect(before.issues.map((issue) => issue.message)).not.toContainEqual(SIDELOAD_ISSUE);
				policy.disableSideloadFlags = true;
				await runsWithoutBroski(world, rig, mcp);
			});
		},
		CLI_TEST_MS,
	);
});
