/**
 * Claude Code in the server layer (adapter README D29): what is wired, and which hook lands in the user's settings
 * after the listener binds. Every file is in a temp home.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	loadOrCreateHookToken,
	removeClaudeCodeTerminalHook,
	setClaudeCodeTerminalHook,
} from "../../../server/claude-code-hooks";
import { createClaudeCodeWiring } from "../../../server/claude-code-wiring";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";

let home: ClaudeHome | undefined;
const scratchDir = mkdtempSync(join(tmpdir(), "broski-server-hooks-"));

afterEach(() => {
	home?.cleanup();
	home = undefined;
});

afterAll(() => {
	rmSync(scratchDir, { recursive: true, force: true });
});

function wiring(terminalAsks: boolean) {
	return createClaudeCodeWiring({
		settings: { terminalAsks },
		cli: () => ({ ok: false, reason: "not needed", notes: [] }),
		version: "0.0.0-test",
		log: () => undefined,
		planFile: join(scratchDir, "claude-plan.json"),
		hookTokenFile: join(scratchDir, "hook-token.json"),
		stateDir: join(scratchDir, "state"),
		holdersRoot: join(scratchDir, "h"),
	});
}

function listener(claude: ClaudeHome) {
	return {
		port: 18274,
		token: "a-token",
		certPath: join(claude.root, "server.cert.pem"),
		log: () => undefined,
		configRoot: claude.configDir,
		tokenFile: tokenFileOf(claude),
	};
}

const tokenFileOf = (claude: ClaudeHome) => join(claude.root, "broski", "hook-token.json");

const settingsOf = (claude: ClaudeHome) => JSON.parse(readFileSync(join(claude.configDir, "settings.json"), "utf8"));

describe("the wiring", () => {
	test("the adapter always, and the hook's receiver exactly while terminal asks are on", () => {
		expect(wiring(true).backend).toBeDefined();
		expect(wiring(true).receiver).toBeDefined();
		expect(wiring(false).backend).toBeDefined();
		expect(wiring(false).receiver).toBeUndefined();
	});
});

describe("the hook set once the listener is bound", () => {
	test("our PermissionRequest hook over https with the certificate trusted", async () => {
		home = createClaudeHome();
		await setClaudeCodeTerminalHook(true, listener(home));
		const settings = settingsOf(home);
		expect(settings.hooks.PermissionRequest[0].hooks[0]).toMatchObject({
			type: "http",
			url: "https://127.0.0.1:18274/cc-terminal-hook",
			headers: { Authorization: "Bearer a-token" },
		});
		expect(settings.env).toEqual({ NODE_EXTRA_CA_CERTS: listener(home).certPath });
		expect("allowedHttpHookUrls" in settings).toBe(false);
	});

	test("terminal asks off removes our hook, and the token it quoted goes with it", async () => {
		home = createClaudeHome();
		const token = await loadOrCreateHookToken(tokenFileOf(home));
		await setClaudeCodeTerminalHook(true, { ...listener(home), token });
		expect(JSON.stringify(settingsOf(home))).toContain("cc-terminal-hook");
		await setClaudeCodeTerminalHook(false, listener(home));
		expect(settingsOf(home)).toEqual({});
		expect(existsSync(tokenFileOf(home))).toBe(false);
		expect(await loadOrCreateHookToken(tokenFileOf(home))).not.toBe(token);
	});

	test("a bridge started again keeps the token, so the user's settings file is not written again", async () => {
		home = createClaudeHome();
		const settingsPath = join(home.configDir, "settings.json");
		const first = await loadOrCreateHookToken(tokenFileOf(home));
		await setClaudeCodeTerminalHook(true, { ...listener(home), token: first });
		const before = { text: readFileSync(settingsPath, "utf8"), mtime: statSync(settingsPath).mtimeMs };
		await Bun.sleep(20);
		const again = await loadOrCreateHookToken(tokenFileOf(home));
		await setClaudeCodeTerminalHook(true, { ...listener(home), token: again });
		expect(again).toBe(first);
		expect(readFileSync(settingsPath, "utf8")).toBe(before.text);
		expect(statSync(settingsPath).mtimeMs).toBe(before.mtime);
		expect(statSync(tokenFileOf(home)).mode & 0o777).toBe(0o600);
	});

	test("broski uninstall takes our hook and our certificate setting out, and leaves the user's keys", async () => {
		home = createClaudeHome();
		const claude = home;
		const settingsPath = join(claude.configDir, "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ model: "opus" }));
		const place = {
			certPath: join(claude.root, "server.cert.pem"),
			log: () => undefined,
			configRoot: claude.configDir,
			tokenFile: tokenFileOf(claude),
		};
		await setClaudeCodeTerminalHook(true, { ...place, port: 18274, token: "a-token" });
		expect(readFileSync(settingsPath, "utf8")).toContain("cc-terminal-hook");
		await removeClaudeCodeTerminalHook(place);
		expect(settingsOf(claude)).toEqual({ model: "opus" });
	});

	test("a listener without TLS gets an http hook and no certificate setting", async () => {
		home = createClaudeHome();
		await setClaudeCodeTerminalHook(true, { ...listener(home), certPath: undefined });
		const settings = settingsOf(home);
		expect(settings.hooks.PermissionRequest[0].hooks[0].url).toBe("http://127.0.0.1:18274/cc-terminal-hook");
		expect(settings.env).toBeUndefined();
		expect(existsSync(join(home.configDir, "settings.json"))).toBe(true);
	});
});
