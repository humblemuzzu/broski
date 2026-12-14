/**
 * The status warns when a `pi` the bridge hosts could not run its find or grep tool: Pi finds fd and rg in the agent
 * dir's `bin` or on PATH, and downloads them only when it is not offline, which a hosted `pi` is unless the user set
 * `PI_OFFLINE` otherwise (pi-coding-agent 1.10.0 `dist/utils/tools-manager.js:13-18, 63-80, 289-297`).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPiParts, piBackendOf } from "../../backends/pi/backend";
import { CHECKED_PI_VERSION } from "../../backends/pi/pi-install";
import type { BackendStatus } from "../../contract";
import { createPiTestEnv, type PiTestEnv } from "./helpers/pi-test-env";
import { HOLDER_COMMAND } from "./helpers/pi-world";

let env: PiTestEnv | undefined;

afterEach(() => {
	env?.dispose();
	env = undefined;
});

function executable(dir: string, name: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n");
	chmodSync(join(dir, name), 0o755);
}

/** The status of a backend whose `pi` only prints its version, with `extra` over a PATH of `path` alone. */
async function statusWith(path: string, extra: Record<string, string> = {}): Promise<BackendStatus> {
	if (!env) throw new Error("no test env");
	const pi = join(env.root, "pi");
	writeFileSync(pi, `#!/bin/sh\necho ${CHECKED_PI_VERSION}\n`);
	chmodSync(pi, 0o755);
	const parts = createPiParts(
		{ catalog: { emit: () => {} } },
		{
			install: {
				cli: { found: true, path: pi },
				env: { HOME: env.home, PATH: path, ...extra },
				agentDir: env.agentDir,
			},
			hostDir: join(env.root, "host"),
			holders: { root: join(env.root, "pi-hosts"), command: HOLDER_COMMAND },
		},
	);
	const backend = piBackendOf(parts);
	try {
		return await backend.status();
	} finally {
		await backend.dispose();
	}
}

function toolWarnings(status: BackendStatus): string[] {
	return status.issues.filter((issue) => issue.message.includes("download")).map((issue) => issue.message);
}

describe("fd and rg for the hosted pi's find and grep tools", () => {
	test("missing from the agent dir's bin and the PATH: a warning naming both and what to do", async () => {
		env = createPiTestEnv();
		const status = await statusWith(join(env.root, "empty-path"));
		const warnings = toolWarnings(status);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("find and grep");
		expect(warnings[0]).toContain("fd and rg");
		expect(warnings[0]).toContain(join(env.agentDir, "bin"));
		expect(warnings[0]).toContain("Run `pi` once in a terminal");
		expect(status.issues.find((issue) => issue.message === warnings[0])?.severity).toBe("warning");
	});

	test("one of them missing: the warning names that one alone", async () => {
		env = createPiTestEnv();
		executable(join(env.agentDir, "bin"), "fd");
		const warnings = toolWarnings(await statusWith(join(env.root, "empty-path")));
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("grep tool");
		expect(warnings[0]).not.toContain("find");
		expect(warnings[0]).not.toContain("fd ");
	});

	test("in the agent dir's bin, where a terminal pi downloads them: nothing to report", async () => {
		env = createPiTestEnv();
		executable(join(env.agentDir, "bin"), "fd");
		executable(join(env.agentDir, "bin"), "rg");
		expect(toolWarnings(await statusWith(join(env.root, "empty-path")))).toEqual([]);
	});

	test("on the PATH, fd under Debian's name too: nothing to report", async () => {
		env = createPiTestEnv();
		const tools = join(env.root, "tools");
		executable(tools, "fdfind");
		executable(tools, "rg");
		expect(toolWarnings(await statusWith(`${join(env.root, "empty-path")}:${tools}`))).toEqual([]);
	});

	test("a file on the PATH that cannot run is not one", async () => {
		env = createPiTestEnv();
		const tools = join(env.root, "tools");
		executable(tools, "rg");
		writeFileSync(join(tools, "fd"), "not a program");
		expect(toolWarnings(await statusWith(tools))).toEqual([expect.stringContaining("find tool")]);
	});

	test("PI_OFFLINE as the user set it decides, read as Pi reads it", async () => {
		env = createPiTestEnv();
		const empty = join(env.root, "empty-path");
		expect(toolWarnings(await statusWith(empty, { PI_OFFLINE: "0" }))).toEqual([]);
		expect(toolWarnings(await statusWith(empty, { PI_OFFLINE: "" }))).toEqual([]);
		expect(toolWarnings(await statusWith(empty, { PI_OFFLINE: "YES" }))).toHaveLength(1);
		expect(toolWarnings(await statusWith(empty, { PI_OFFLINE: "true" }))).toHaveLength(1);
	});
});
