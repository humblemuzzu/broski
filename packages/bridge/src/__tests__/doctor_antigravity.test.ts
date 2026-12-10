/**
 * The doctor's Antigravity check. Its sources are injected, and the one doctor run here is under a profile without
 * dependencies or agents, with `antigravity.cliPath` naming a script that only notes it was run: no `agy` is started.
 * `agy login --status` runs against stand-in scripts that answer as agy 1.5.28 and an older `agy` do.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCliVersion } from "../adapter-kit/cli-version";
import type { SignIn } from "../backends/antigravity/catalog/catalogs";
import { AGY_INSTALL_FIX, AGY_SIGN_IN_FIX } from "../backends/antigravity/install";
import { type LoginStatus, loginStatus } from "../backends/antigravity/login-status";
import { getDefaultConfig } from "../config";
import { DEFAULT_PORT } from "../config/port";
import { type AgyCheckSources, agyCliCheck } from "../doctor/checks/antigravity";
import { runAllChecks } from "../doctor/checks/index";
import type { DoctorContext } from "../doctor/context";
import { linkPaths } from "../doctor/link-paths";

const AGY = { found: true, path: "/Users/me/.local/bin/agy" } as const;
/** agy 1.5.28's answer to `agy login --status` without a sign-in. */
const NOT_SIGNED_IN = "Error: not signed in; run 'agy login' to sign in";

/**
 * Sources whose `login --status` answers `login` (nothing by default, as an `agy` before 1.5.28) and whose probe sees
 * `signIn`.
 */
function sources(signIn: SignIn, faults: string[] = [], login?: LoginStatus) {
	const asked: string[] = [];
	const injected: AgyCheckSources = {
		version: async (path) => {
			asked.push(`version ${path}`);
			return { version: "1.5.28" };
		},
		loginStatus: async (cli) => {
			asked.push(`login --status ${cli.path}`);
			return login;
		},
		probe: async (cli) => {
			asked.push(`probe ${cli.path}`);
			return { signIn, faults };
		},
	};
	return { asked, injected };
}

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "broski-doctor-agy-")));
	roots.push(root);
	return root;
}

/** An `agy` that runs `body` as a shell script. */
function scriptedAgy(body: string) {
	const path = join(tempRoot(), "agy");
	writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return { found: true, path } as const;
}

describe("the doctor's agy check", () => {
	test("without agy says it is optional and asks nothing", async () => {
		const { asked, injected } = sources({ kind: "signed_in" });
		const check = await agyCliCheck({ found: false, reason: "agy is not on PATH" }, injected);
		expect(check).toEqual({
			id: "antigravity",
			category: "dependencies",
			status: "info",
			message: "Antigravity CLI not found (optional)",
			details: ["agy is not on PATH"],
		});
		expect(asked).toEqual([]);
	});

	test("with an agy that does not run says so and opens no session", async () => {
		const asked: string[] = [];
		const check = await agyCliCheck(AGY, {
			version: async () => ({ problem: "agy --version exited with code 1" }),
			loginStatus: async () => {
				asked.push("login --status");
				return { kind: "signed_in" };
			},
			probe: async () => {
				asked.push("probe");
				return { signIn: { kind: "signed_in" }, faults: [] };
			},
		});
		expect(check).toMatchObject({
			status: "warning",
			details: ["agy --version exited with code 1"],
			fix: AGY_INSTALL_FIX,
		});
		expect(asked).toEqual([]);
	});

	test("takes the sign-in from `agy login --status` and opens no session", async () => {
		const signedIn = sources({ kind: "unknown" }, [], { kind: "signed_in" });
		expect(await agyCliCheck(AGY, signedIn.injected)).toEqual({
			id: "antigravity",
			category: "dependencies",
			status: "ok",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), signed in`,
		});
		expect(signedIn.asked).toEqual([`version ${AGY.path}`, `login --status ${AGY.path}`]);
		const signedOut = sources({ kind: "unknown" }, [], { kind: "signed_out", text: NOT_SIGNED_IN });
		expect(await agyCliCheck(AGY, signedOut.injected)).toMatchObject({
			status: "warning",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), not signed in`,
			details: [NOT_SIGNED_IN],
			fix: AGY_SIGN_IN_FIX,
		});
		expect(signedOut.asked).toEqual([`version ${AGY.path}`, `login --status ${AGY.path}`]);
	});

	test("opens a session for the sign-in when `agy login --status` says nothing of it", async () => {
		const signedIn = sources({ kind: "signed_in" });
		expect(await agyCliCheck(AGY, signedIn.injected)).toEqual({
			id: "antigravity",
			category: "dependencies",
			status: "ok",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), signed in`,
		});
		expect(signedIn.asked).toEqual([`version ${AGY.path}`, `login --status ${AGY.path}`, `probe ${AGY.path}`]);
		const signedOut = await agyCliCheck(AGY, sources({ kind: "signed_out", text: "Authentication required" }).injected);
		expect(signedOut).toMatchObject({
			status: "warning",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), not signed in`,
			details: ["Authentication required"],
			fix: AGY_SIGN_IN_FIX,
		});
		const unknown = await agyCliCheck(AGY, sources({ kind: "unknown" }).injected);
		expect(unknown).toMatchObject({
			status: "info",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), sign-in not reported`,
		});
	});

	test("lists what agy sent that the bridge could not read", async () => {
		const failed: SignIn = { kind: "failed", text: "agy did not answer session/new within 60 s" };
		const check = await agyCliCheck(AGY, sources(failed, ["agy sent a line that is not JSON"]).injected);
		expect(check).toMatchObject({
			status: "warning",
			message: `Antigravity CLI 1.5.28 (${AGY.path}), could not open a session`,
			details: ["agy did not answer session/new within 60 s", "agy sent a line that is not JSON"],
		});
	});

	test("is not run by a doctor whose profile has no dependencies", async () => {
		const dir = tempRoot();
		const script = join(dir, "agy");
		writeFileSync(script, '#!/bin/sh\n: > "$0.ran"\n', { mode: 0o755 });
		const home = join(dir, ".broski");
		const defaults = getDefaultConfig();
		const ctx: DoctorContext = {
			config: { ...defaults, antigravity: { ...defaults.antigravity, cliPath: script } },
			port: DEFAULT_PORT,
			paths: {
				home,
				bin: join(home, "bin"),
				logs: join(home, "logs"),
				tls: join(home, "tls"),
				tokenFile: join(home, "token.json"),
				logFile: join(home, "logs", "bridge.log"),
				errorLogFile: join(home, "logs", "bridge.error.log"),
				configFile: join(home, "config.json"),
			},
			link: linkPaths(join(home, "link")),
		};
		const checks = await runAllChecks(ctx, { profile: "security" });
		expect(new Set(checks.map((check) => check.category))).toEqual(new Set(["security"]));
		expect(existsSync(`${script}.ran`)).toBe(false);
	}, 60_000);
});

describe("agy login --status", () => {
	const env = { PATH: process.env.PATH ?? "" };

	test("signed in is its exit 0 alone: what it prints of the account is not kept", async () => {
		const agy = scriptedAgy(`echo "$@" > "$0.args"\necho 'Signed in as tester@example.com (Google OAuth).'`);
		expect(await loginStatus(agy, env)).toEqual({ kind: "signed_in" });
		expect(readFileSync(`${agy.path}.args`, "utf8")).toBe("login --status\n");
	});

	test("signed out is agy's exit 1 saying so, in its words", async () => {
		const agy = scriptedAgy(`echo "${NOT_SIGNED_IN}" >&2\nexit 1`);
		expect(await loginStatus(agy, env)).toEqual({ kind: "signed_out", text: NOT_SIGNED_IN });
	});

	test("an agy before 1.5.28, another failure, or none says nothing, and the doctor opens a session", async () => {
		const older = scriptedAgy(
			`[ "$1" = --version ] && { echo 1.5.27; exit 0; }\necho 'Error: unexpected argument "login".' >&2\nexit 2`,
		);
		expect(await loginStatus(older, env)).toBeUndefined();
		const probed = await agyCliCheck(older, {
			version: (path) => readCliVersion(path, env),
			loginStatus: (cli) => loginStatus(cli, env),
			probe: async () => ({ signIn: { kind: "signed_in" }, faults: [] }),
		});
		expect(probed).toMatchObject({ status: "ok", message: `Antigravity CLI 1.5.27 (${older.path}), signed in` });
		const failing = scriptedAgy("echo 'Error: the keyring is locked' >&2\nexit 1");
		expect(await loginStatus(failing, env)).toBeUndefined();
		expect(await loginStatus({ found: true, path: join(tempRoot(), "missing") }, env)).toBeUndefined();
	});

	test("past its timeout says nothing, and ends with everything it started", async () => {
		const agy = scriptedAgy('sleep 30 & echo $! > "$0.pid"\nwait');
		const started = performance.now();
		expect(await loginStatus(agy, env, 1_500)).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(10_000);
		const child = Number(readFileSync(`${agy.path}.pid`, "utf8").trim());
		expect(() => process.kill(child, 0)).toThrow();
	});
});
