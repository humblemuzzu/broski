/**
 * The installed hook driven by the real CLI (adapter README D29), for the hook tests: a spike session whose CLI posts
 * its PermissionRequest to the bridge's receiver behind the loopback listener, and what came of it. The CLI's
 * `canUseTool` stands for the terminal's own prompt: the CLI shows it at once and the hook races it.
 */

import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { TerminalAskHandler } from "../../../backends/claude-code/ports/terminal";
import { installTerminalHook } from "../../../backends/claude-code/terminal/hook-install";
import { TERMINAL_HOOK_TIMEOUT_SECONDS } from "../../../backends/claude-code/terminal/hook-settings";
import { createTerminalHookReceiver } from "../../../server/cc-terminal-hook";
import { serveLoopback } from "../../../server/loopback-listener";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";
import { isIdle, startSpike } from "../spike/rig/session";
import { makeBridgeCert, makeLoopbackCert } from "./tls";

export const CLI_TEST_MS = 60_000;
export const TOKEN = "test-token-9f8e7d";
export const WRITE = [
	{ toolCalls: [{ name: "Write", args: { file_path: "notes.txt", content: "hi\n" } }] },
	{ text: ["Done."] },
];

export const QUESTION = [
	{
		toolCalls: [
			{
				name: "AskUserQuestion",
				args: {
					questions: [
						{
							question: "Which store?",
							header: "Store",
							options: [
								{ label: "SQLite", description: "one file" },
								{ label: "Redis", description: "a server" },
							],
							multiSelect: false,
						},
					],
				},
			},
		],
	},
	{ text: ["Done."] },
];

export interface Terminal {
	/** The person at the terminal answers its prompt this long after it appears; never, when undefined. */
	readonly answersAfterMs?: number;
	readonly behavior?: "allow" | "deny";
}

export interface Outcome {
	readonly wrote: boolean;
	readonly toolResult: string;
	readonly terminalReasons: string[];
	readonly hookRequests: number;
	readonly authorization: (string | null)[];
	readonly asks: unknown[];
	readonly promptShown: boolean;
	readonly promptWithdrawn: boolean;
	readonly promptAnswered: boolean;
	readonly startedAt: number;
	readonly promptShownAt: number | undefined;
	readonly requestDroppedAt: number | undefined;
}

export interface RunOptions {
	timeoutSeconds?: number;
	terminal?: Terminal;
	san?: boolean;
	namesCertificate?: boolean;
	pinned?: readonly string[];
	bridgeCert?: boolean;
	/** The hook stays installed but nothing listens at its URL, as after the bridge stopped. */
	bridgeGone?: boolean;
	turns?: typeof WRITE | typeof QUESTION;
}

type Cert = Awaited<ReturnType<typeof makeBridgeCert>>;

export async function run(handler: TerminalAskHandler, options: RunOptions = {}): Promise<Outcome> {
	const cert = options.bridgeCert ? await makeBridgeCert() : makeLoopbackCert({ san: options.san });
	const home = createClaudeHome();
	const bridge = hookReceiver(handler, cert);
	const prompt = terminalPrompt(options.terminal ?? {});
	const startedAt = Date.now();
	try {
		await installHook(home, bridge.port, cert, options);
		if (options.bridgeGone) bridge.stop();
		const spike = startSpike({
			home,
			permissionMode: "default",
			server: { sideRequests: false },
			turns: options.turns ?? WRITE,
			options: { canUseTool: prompt.canUseTool },
		});
		try {
			spike.send("write it");
			await spike.waitFor(isIdle, { timeoutMs: 40_000 });
			const result = spike.messages.find((m) => m.type === "user" && m.tool_use_result !== undefined);
			expect(spike.server.escapes()).toEqual([]);
			return {
				wrote: existsSync(join(home.projectDir, "notes.txt")),
				toolResult: JSON.stringify(result?.type === "user" ? result.message.content : null),
				terminalReasons: spike.results().map((r) => String(r.terminal_reason)),
				...bridge.seen(),
				...prompt.seen(),
				startedAt,
			};
		} finally {
			await spike.close();
		}
	} finally {
		bridge.stop();
		home.cleanup();
		cert.cleanup();
	}
}

/** The bridge's receiver behind a loopback listener that checks the token, and what reached it. */
function hookReceiver(handler: TerminalAskHandler, cert: Cert) {
	const authorization: (string | null)[] = [];
	const asks: unknown[] = [];
	let hookRequests = 0;
	let requestDroppedAt: number | undefined;
	const receiver = createTerminalHookReceiver({
		hold: async () => ({ status: "accepted" }),
		release: () => undefined,
		log: () => undefined,
	});
	receiver.setHandler((ask, signal, hold) => {
		asks.push(ask);
		signal.addEventListener("abort", () => (requestDroppedAt = Date.now()), { once: true });
		return handler(ask, signal, hold);
	});
	const server = serveLoopback({
		port: 0,
		tls: cert,
		websocket: { message: () => undefined },
		fetch: (request) => {
			hookRequests += 1;
			authorization.push(request.headers.get("authorization"));
			if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("no", { status: 401 });
			return receiver.handle(request);
		},
	});
	return {
		port: server.port,
		stop: () => server.stop(true),
		seen: () => ({ hookRequests, authorization, asks, requestDroppedAt }),
	};
}

async function installHook(home: ClaudeHome, port: number | undefined, cert: Cert, options: RunOptions): Promise<void> {
	const installed = await installTerminalHook(home.configDir, {
		url: `https://127.0.0.1:${port}/cc-terminal-hook`,
		token: TOKEN,
		timeoutSeconds: options.timeoutSeconds ?? TERMINAL_HOOK_TIMEOUT_SECONDS,
		...(options.namesCertificate !== false && { caCertPath: cert.certPath }),
	});
	expect(installed.status).toBe("installed");
	if (!options.pinned) return;
	const file = join(home.configDir, "settings.json");
	const settings = JSON.parse(readFileSync(file, "utf8"));
	settings.allowedHttpHookUrls = options.pinned;
	writeFileSync(file, JSON.stringify(settings));
}

/** The terminal's own prompt: shown at once, answered by the person after a while or never, withdrawn by the CLI. */
function terminalPrompt(terminal: Terminal): { canUseTool: CanUseTool; seen: () => PromptSeen } {
	let promptShownAt: number | undefined;
	let promptWithdrawn = false;
	let promptAnswered = false;
	const canUseTool: CanUseTool = (_name, input, { signal }) =>
		new Promise((resolve) => {
			promptShownAt = Date.now();
			signal.addEventListener(
				"abort",
				() => {
					promptWithdrawn = true;
					resolve({ behavior: "deny", message: "withdrawn" });
				},
				{ once: true },
			);
			if (terminal.answersAfterMs === undefined) return;
			setTimeout(() => {
				promptAnswered = true;
				resolve(
					terminal.behavior === "deny"
						? { behavior: "deny", message: "the terminal said no" }
						: { behavior: "allow", updatedInput: input },
				);
			}, terminal.answersAfterMs);
		});
	return {
		canUseTool,
		seen: () => ({ promptShown: promptShownAt !== undefined, promptShownAt, promptWithdrawn, promptAnswered }),
	};
}

type PromptSeen = Pick<Outcome, "promptShown" | "promptShownAt" | "promptWithdrawn" | "promptAnswered">;
