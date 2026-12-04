/**
 * A real bridge with Claude Code wired serves the terminal hook's route behind its bearer token and, once it
 * listens, puts the hook in the user's Claude settings (`CLAUDE_CONFIG_DIR`, a temp dir here). The adapter itself is
 * not registered with the core (its production factory would read the real home); `contract_pi_registration` covers
 * its registration.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createClaudeCodeWiring } from "../../../server/claude-code-wiring";
import { E2E_TEST_TIMEOUT_MS, setupTestEnv, startBridge, type TestEnv } from "../../e2e/harness";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";

let env: TestEnv | undefined;
let claude: ClaudeHome | undefined;
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;

afterEach(() => {
	env?.restore();
	claude?.cleanup();
	env = undefined;
	claude = undefined;
	if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
	else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
});

const ASK = {
	hook_event_name: "PermissionRequest",
	session_id: crypto.randomUUID(),
	transcript_path: "/nowhere.jsonl",
	cwd: "/nowhere",
	tool_name: "Bash",
	tool_input: { command: "ls" },
};

async function settingsWritten(path: string): Promise<Record<string, unknown>> {
	const deadline = Date.now() + 5_000;
	while (!existsSync(path)) {
		if (Date.now() > deadline) throw new Error("the hook was never written");
		await Bun.sleep(20);
	}
	return JSON.parse(readFileSync(path, "utf8"));
}

describe("a bridge with Claude Code wired", () => {
	test(
		"answers the terminal hook behind its token and installs the hook pointing at itself",
		async () => {
			env = setupTestEnv();
			claude = createClaudeHome();
			process.env.CLAUDE_CONFIG_DIR = claude.configDir;
			const wiring = createClaudeCodeWiring({
				settings: { terminalAsks: true },
				cli: () => ({ ok: false, reason: "not needed", notes: [] }),
				version: "0.0.0-e2e",
				log: () => undefined,
				planFile: join(claude.root, "claude-plan.json"),
			});
			const bridge = await startBridge({ claudeCode: wiring });
			try {
				const url = `http://127.0.0.1:${bridge.port}/cc-terminal-hook`;
				const post = (headers: Record<string, string>) =>
					fetch(url, { method: "POST", headers, body: JSON.stringify(ASK) });
				expect((await post({})).status).toBe(401);
				const answered = await post({ authorization: `Bearer ${bridge.hookToken}` });
				expect(answered.status).toBe(200);
				expect(await answered.json()).toEqual({});
				const settings = await settingsWritten(join(claude.configDir, "settings.json"));
				expect(JSON.stringify(settings)).toContain(url);
				expect(JSON.stringify(settings)).toContain(`Bearer ${bridge.hookToken}`);
				expect(JSON.stringify(settings)).not.toContain(bridge.token);
			} finally {
				await bridge.stop();
			}
		},
		E2E_TEST_TIMEOUT_MS,
	);

	test(
		"started again on its port with the same state, leaves the user's settings file as it was",
		async () => {
			env = setupTestEnv();
			claude = createClaudeHome();
			process.env.CLAUDE_CONFIG_DIR = claude.configDir;
			const settingsPath = join(claude.configDir, "settings.json");
			const options = { hookTokenFile: join(claude.root, "broski", "hook-token.json") };
			const planFile = join(claude.root, "broski", "claude-plan.json");
			const wired = () =>
				createClaudeCodeWiring({
					settings: { terminalAsks: true },
					cli: () => ({ ok: false, reason: "not needed", notes: [] }),
					version: "0.0.0-e2e",
					log: () => undefined,
					planFile,
				});
			const first = await startBridge({ ...options, claudeCode: wired() });
			await settingsWritten(settingsPath);
			const written = { text: readFileSync(settingsPath, "utf8"), mtime: statSync(settingsPath).mtimeMs };
			await first.stop();
			const second = await startBridge({ ...options, port: first.port, claudeCode: wired() });
			try {
				await Bun.sleep(300);
				expect(second.hookToken).toBe(first.hookToken);
				expect(readFileSync(settingsPath, "utf8")).toBe(written.text);
				expect(statSync(settingsPath).mtimeMs).toBe(written.mtime);
			} finally {
				await second.stop();
			}
		},
		E2E_TEST_TIMEOUT_MS,
	);
});
