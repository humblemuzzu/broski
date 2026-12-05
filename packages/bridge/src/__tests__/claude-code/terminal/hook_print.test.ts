/**
 * Adapter README D29 on the real CLI: a `claude -p` run nobody sits at, with the hook installed, asks for a Write. The
 * hooks reference: "In a `-p` run … nobody can answer a prompt. A call that would prompt you is denied there unless
 * something approves it, such as a PermissionRequest hook." Its register entry (`entrypoint: "sdk-cli"`) says so, so the
 * adapter's handler answers the hook `{}` at once and nothing is held for the phone: the CLI denies the Write and the
 * run ends, as it would without the hook.
 */

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TerminalAskHandler } from "../../../backends/claude-code/ports/terminal";
import { installTerminalHook } from "../../../backends/claude-code/terminal/hook-install";
import { TERMINAL_HOOK_TIMEOUT_SECONDS } from "../../../backends/claude-code/terminal/hook-settings";
import { createTerminalHookReceiver } from "../../../server/cc-terminal-hook";
import { serveLoopback } from "../../../server/loopback-listener";
import { type ClaudeHome, claudeTestEnv, createClaudeHome } from "../../helpers/claude-home";
import { type ScriptedAnthropic, serveScriptedAnthropic } from "../../helpers/scripted-anthropic-server";
import { testClaudeBinary } from "../helpers/test-claude-cli";
import { expectNoOrphans } from "../spike/rig/orphans";
import { terminalRig } from "./rig";
import { makeLoopbackCert } from "./tls";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
/** Far below the hook's own timeout (a day): a run the bridge held would still be waiting. */
const RUN_BOUND_MS = 30_000;
const TOKEN = "print-run-hook-token";

/** The bridge's receiver behind a loopback listener that checks the token: what it held and what it answered. */
function hookListener(handler: TerminalAskHandler, cert: ReturnType<typeof makeLoopbackCert>) {
	const holds: string[] = [];
	const answers: unknown[] = [];
	const receiver = createTerminalHookReceiver({
		hold: async (ref) => {
			holds.push(ref.sessionId);
			return { status: "accepted" };
		},
		release: () => undefined,
		log: () => undefined,
	});
	receiver.setHandler(handler);
	const listener = serveLoopback({
		port: 0,
		tls: cert,
		websocket: { message: () => undefined },
		fetch: async (request) => {
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
			const response = await receiver.handle(request);
			answers.push(await response.clone().json());
			return response;
		},
	});
	return { listener, holds, answers };
}

/** `claude -p` asked to write, nobody at it: its exit code, or "still running" past the bound. */
async function printRun(home: ClaudeHome, server: ScriptedAnthropic): Promise<number | string> {
	const env = claudeTestEnv({ url: server.url, home, proxy: server.proxyUrl });
	const args = [testClaudeBinary(), "-p", "--permission-mode", "default", "write the notes"];
	const run = Bun.spawn(args, { cwd: home.projectDir, env, stdout: "ignore", stderr: "ignore" });
	const ended = await Promise.race([run.exited, Bun.sleep(RUN_BOUND_MS).then(() => "still running")]);
	if (ended === "still running") run.kill();
	return ended;
}

describe("a claude -p run with the hook installed", () => {
	test(
		"gets no decision at once for a Write it cannot prompt for: nothing is held, and the CLI denies it",
		async () => {
			const home = createClaudeHome();
			const cert = makeLoopbackCert();
			const server = serveScriptedAnthropic(
				[{ toolCalls: [{ name: "Write", args: { file_path: "notes.txt", content: "hi\n" } }] }, { text: ["Done."] }],
				{ sideRequests: false },
			);
			let handler: TerminalAskHandler | undefined;
			const rig = terminalRig(home, { terminal: { hookAsks: (next) => (handler = next) } });
			await rig.watch.start();
			if (handler === undefined) throw new Error("the adapter gave no handler");
			const { listener, holds, answers } = hookListener(handler, cert);
			try {
				const installed = await installTerminalHook(home.configDir, {
					url: `https://127.0.0.1:${listener.port}/cc-terminal-hook`,
					token: TOKEN,
					timeoutSeconds: TERMINAL_HOOK_TIMEOUT_SECONDS,
					caCertPath: cert.certPath,
				});
				expect(installed.status).toBe("installed");
				expect(await printRun(home, server)).toBe(0);
				expect(answers).toEqual([{}]);
				expect(holds).toEqual([]);
				expect(rig.records).toEqual([]);
				expect(existsSync(join(home.projectDir, "notes.txt"))).toBe(false);
				expect(JSON.stringify(server.mainRequests()[1]?.body)).toContain('"is_error":true');
				expect(server.escapes()).toEqual([]);
			} finally {
				listener.stop(true);
				await rig.watch.dispose();
				server.stop();
				cert.cleanup();
				home.cleanup();
			}
		},
		CLI_TEST_MS,
	);
});
