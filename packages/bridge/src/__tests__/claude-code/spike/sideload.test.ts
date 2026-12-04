/**
 * `disableSideloadFlags` on the real CLI (adapter README D5): a policy tier that sets it refuses a launch carrying an MCP
 * server of its own (`sideload_flags_disabled`, the stdin form of `mcpServersDelivery: "initialize"` included), starts
 * one without it, and the SDK's settings read names it as managed,
 * which is what the catalogue reads before a host leases the bridge's server. The policy tier is the SDK's
 * `managedSettings`: the managed-settings file the CLI reads on macOS is in `/Library/Application Support/ClaudeCode/`,
 * which no test may write.
 */

import { describe, expect, test } from "bun:test";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { sideloadBlockedBy } from "../../../backends/claude-code/models/notify-issues";
import { claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { expectNoOrphans } from "./rig/orphans";
import { startSpike } from "./rig/session";

expectNoOrphans();

const CLI_TEST_MS = 30_000;
const POLICY = { disableSideloadFlags: true };
const SERVER: Options["mcpServers"] = { other: { type: "http", url: "http://127.0.0.1:9/mcp" } };

async function firstResult(mcpServers: Options["mcpServers"] | undefined) {
	const spike = startSpike({
		env: { CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" },
		permissionMode: "default",
		turns: [{ text: ["started"] }],
		options: { managedSettings: POLICY, ...(mcpServers && { mcpServers, mcpServersDelivery: "initialize" }) },
	});
	try {
		spike.send("hello");
		const result = await spike.waitFor((message) => message.type === "result").catch(() => undefined);
		const init = await spike.q.initializationResult().catch(() => undefined);
		return { result: result?.type === "result" ? result : undefined, init };
	} finally {
		await spike.close();
	}
}

describe("disableSideloadFlags in the policy tier", () => {
	test(
		"refuses a launch that brings an MCP server of its own, by its reason",
		async () => {
			const { result, init } = await firstResult(SERVER);
			expect(init).toBeUndefined();
			expect(result?.subtype === "success" ? undefined : result?.startup_failure_reason).toBe(
				"sideload_flags_disabled",
			);
		},
		CLI_TEST_MS,
	);

	test(
		"starts a launch without one",
		async () => {
			const { result, init } = await firstResult(undefined);
			expect(init?.mcp_servers_applied).toBeUndefined();
			expect(result).toMatchObject({ subtype: "success", is_error: false });
		},
		CLI_TEST_MS,
	);

	test(
		"is named managed by the SDK's settings read, so the catalogue counts it",
		async () => {
			const home = createClaudeHome();
			const sdk = isolatedClaudeSdk(claudeTestEnv({ url: "http://127.0.0.1:9", home }));
			try {
				const managed = await sdk.resolveSettings({ settingSources: ["user"], managedSettings: POLICY });
				expect(sideloadBlockedBy(managed)).toBe(true);
				expect(sideloadBlockedBy(await sdk.resolveSettings({ settingSources: ["user"] }))).toBe(false);
			} finally {
				await sdk.dispose();
				home.cleanup();
			}
		},
		CLI_TEST_MS,
	);
});
