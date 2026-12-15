/**
 * The bridge core serves Pi, Claude Code and Antigravity; a real bridge serves Pi to a phone on its link socket.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../config";
import { BackendStatus } from "../contract";
import { createBridgeMcp } from "../server/bridge-mcp";
import { createClaudeCodeWiring } from "../server/claude-code-wiring";
import { contractOptions } from "../server/contract-backends";
import { E2E_TEST_TIMEOUT_MS, startBridge } from "./e2e/harness";
import { connectPhone } from "./helpers/link-contract-client";
import { createPiTestEnv, type PiTestEnv } from "./pi/helpers/pi-test-env";

let env: PiTestEnv | undefined;
const scratchDir = mkdtempSync(join(tmpdir(), "broski-pi-registration-"));

afterEach(() => {
	env?.dispose();
	env = undefined;
});

afterAll(() => {
	rmSync(scratchDir, { recursive: true, force: true });
});

const wiring = createClaudeCodeWiring({
	settings: { terminalAsks: true },
	cli: () => ({ ok: false, reason: "not needed", notes: [] }),
	version: "0.0.0-test",
	log: () => undefined,
	planFile: join(scratchDir, "claude-plan.json"),
	hookTokenFile: join(scratchDir, "hook-token.json"),
	stateDir: join(scratchDir, "state"),
	holdersRoot: join(scratchDir, "cc-hosts"),
});

const options = () =>
	contractOptions({
		claudeCode: wiring,
		config: getDefaultConfig(),
		mcp: createBridgeMcp({ version: "0.0.0-test", notify: true }),
		log: () => undefined,
		piHoldersRoot: join(scratchDir, "pi-hosts"),
	});

describe("which backends the core serves", () => {
	test("pi, Claude Code and Antigravity", () => {
		expect((options().backends ?? []).map(([id]) => id)).toEqual(["pi", "claude-code", "antigravity"]);
	});
});

describe("a bridge", () => {
	test(
		"serves pi to a phone, with Pi's status from the throwaway agent dir",
		async () => {
			env = createPiTestEnv();
			process.env.BROSKI_PI_LINK_DIR = join(env.root, "pi-link");
			const socketPath = join(env.root, "link.sock");
			const bridge = await startBridge({
				linkSocket: socketPath,
				contract: {
					// Claude Code's production factory reads the real home; only Pi runs here, in its throwaway agent dir.
					backends: (options().backends ?? []).filter(([id]) => id === "pi"),
					journalDirectory: join(env.root, "journals"),
				},
			});
			const phone = await connectPhone(socketPath, "phone");
			await phone.hello();
			try {
				const status = await phone.ok("backend.status", { backend: "pi" });
				expect(BackendStatus.safeParse(status.status).success).toBe(true);
				expect(status.status).toMatchObject({ installed: true, auth: "signed_out", usable: false });
				const listed = await phone.ok("backends.list", {});
				expect(listed.backends.map((backend) => backend.id)).toEqual(["pi"]);
				expect(listed.backends[0]?.capabilities).toMatchObject({ fork: true });
			} finally {
				await bridge.stop();
			}
		},
		E2E_TEST_TIMEOUT_MS,
	);
});
