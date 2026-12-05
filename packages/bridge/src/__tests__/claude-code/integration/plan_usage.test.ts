/**
 * Adapter README D14 end to end on the real CLI: the API's rate-limit headers on a hosted session's turn become the
 * CLI's `rate_limit_event`, the adapter hands its windows to the bridge's Claude plan meter (`usage/claude-plan.ts`),
 * and the usage reader answers them, kept across a restart. Nothing reads a Claude sign-in or asks Anthropic's usage
 * endpoint: the scripted endpoint counts every request outside the Messages API as an escape.
 *
 * The CLI reads those headers only for a session it counts as a plan's (a claude.ai sign-in, or a Cloud gateway's
 * token, which the 2.1.336 binary tells from a JWT whose `aud` is `claude-gateway`); the test signs in with such a
 * token, unsigned, since nothing checks it but the CLI.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { stopHolders } from "../../../adapter-kit/holder/holders";
import { claudeCodeBackendFactory } from "../../../backends/claude-code/factory";
import type { AgentBackend } from "../../../contract";
import { CatalogRecorder, SessionRecorder } from "../../../contract/testing/conformance-harness";
import { claudePlan } from "../../../usage/claude-plan";
import { machineUsage } from "../../../usage/usage-reader";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { type ScriptedAnthropic, serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { isolatedClaudeSdk } from "../helpers/isolated-sdk";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { testHolders } from "../helpers/test-holders";
import { expectNoOrphans } from "../spike/rig/orphans";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const WAIT_MS = 20_000;
const FIVE_HOUR_RESET = Math.floor(Date.now() / 1000) + 3 * 3600;
const WEEK_RESET = Math.floor(Date.now() / 1000) + 4 * 86_400;
const RATE_LIMIT_HEADERS = {
	"anthropic-ratelimit-unified-status": "allowed",
	"anthropic-ratelimit-unified-reset": String(WEEK_RESET),
	"anthropic-ratelimit-unified-representative-claim": "seven_day",
	"anthropic-ratelimit-unified-5h-status": "allowed",
	"anthropic-ratelimit-unified-5h-utilization": "0.12",
	"anthropic-ratelimit-unified-5h-reset": String(FIVE_HOUR_RESET),
	"anthropic-ratelimit-unified-7d-status": "allowed",
	"anthropic-ratelimit-unified-7d-utilization": "0.25",
	"anthropic-ratelimit-unified-7d-reset": String(WEEK_RESET),
};

function base64url(value: object): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

const GATEWAY_TOKEN = `${base64url({ alg: "none", typ: "JWT" })}.${base64url({ aud: "claude-gateway" })}.x`;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface World {
	readonly home: ClaudeHome;
	readonly server: ScriptedAnthropic;
	readonly backend: AgentBackend;
	readonly planFile: string;
}

async function world(): Promise<World> {
	const home = createClaudeHome();
	cleanups.push(() => home.cleanup());
	const server = serveScriptedAnthropic([{ text: ["Hello."], headers: RATE_LIMIT_HEADERS }]);
	cleanups.push(() => server.stop());
	const env = {
		...claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl }),
		ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN,
	};
	const planFile = join(home.root, "broski", "usage", "claude.json");
	const plan = claudePlan(planFile, () => undefined);
	const holders = testHolders(home.root);
	cleanups.push(async () => void (await stopHolders(holders.root)));
	const backend = await claudeCodeBackendFactory({
		cli: { found: true, path: testClaudeBinary() },
		env,
		stateDir: join(home.root, "broski-state"),
		holders,
		clientApp: "broski/test",
		sdk: isolatedClaudeSdk(env),
		planReadings: plan.note,
	})({ catalog: new CatalogRecorder(WAIT_MS) });
	cleanups.push(() => backend.dispose());
	return { home, server, backend, planFile };
}

describe("Claude's plan meter", () => {
	test(
		"shows the windows a hosted session's CLI reported, also after the bridge starts again",
		async () => {
			const w = await world();
			const recorder = new SessionRecorder(WAIT_MS);
			const opened = await w.backend.open({ kind: "new", options: { cwd: w.home.projectDir } }, recorder);
			if (opened.status !== "accepted") throw new Error(opened.rejection.message);
			const control = opened.session.control;
			if (control === undefined) throw new Error("a new session has control");
			const prompt = { clientRequestId: crypto.randomUUID(), mode: "start" as const, text: "hi", attachments: [] };
			expect((await control.prompt(prompt)).status).toBe("accepted");
			await recorder.waitFor((records) => records.find((r) => r.event.type === "run_finished"), "the run's end");
			const rateLimits = recorder.items.flatMap((r) => (r.event.type === "extension" ? [r.event.extension] : []));
			expect(rateLimits).toContainEqual(
				expect.objectContaining({ kind: "rate_limit", window: "seven_day", usingOverage: false }),
			);
			await opened.session.close();

			const restarted = claudePlan(w.planFile, () => undefined);
			const usage = machineUsage(
				{ now: Date.now, run: async () => undefined },
				join(w.home.root, "broski"),
				() => undefined,
				restarted.source,
				() => undefined,
			);
			const read = await usage.read();
			if (read.status !== "accepted") throw new Error("usage was not read");
			expect(read.meters).toHaveLength(1);
			expect(read.meters[0]).toMatchObject({ plan: "claude", displayName: "Claude" });
			expect(
				read.meters[0]?.windows.map(({ id, span, usedPercent, resetsAt }) => ({ id, span, usedPercent, resetsAt })),
			).toEqual([
				{ id: "five_hour", span: "five_hour", usedPercent: 12, resetsAt: FIVE_HOUR_RESET * 1000 },
				{ id: "seven_day", span: "week", usedPercent: 25, resetsAt: WEEK_RESET * 1000 },
			]);
			expect(w.server.escapes()).toEqual([]);
		},
		CLI_TEST_MS,
	);
});
