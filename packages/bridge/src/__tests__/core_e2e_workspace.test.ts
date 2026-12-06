/**
 * The workspace end to end over the real broski-link path: a real bridge, whose seam gives the core the
 * production workspace (path policy, git), reached by phones on its unix socket.
 */

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { E2E_TEST_TIMEOUT_MS, setupTestEnv } from "./e2e/harness";
import { removeRoot, startCoreBridge } from "./helpers/core-bridge";
import { accepted } from "./helpers/workspace-rig";

setDefaultTimeout(E2E_TEST_TIMEOUT_MS);

const env = setupTestEnv();
const roots: string[] = [];

afterAll(() => {
	for (const root of roots) removeRoot(root);
	env.restore();
});

describe("the workspace over the link", () => {
	test("a folder outside the bases or missing is refused alike as an agent's working directory and as a workspace path", async () => {
		const rig = await startCoreBridge();
		roots.push(rig.root);
		try {
			const phone = await rig.phone("phone");
			for (const [path, code] of [
				["/etc", "forbidden"],
				[join(rig.cwd, "nowhere"), "not_found"],
			] as const) {
				const asWorkingDirectory = (await phone.ok("session.create", { backend: "pi", options: { cwd: path } })).result;
				const asWorkspacePath = (await phone.ok("fs.read", { path })).result;
				expect(asWorkingDirectory).toMatchObject({ status: "rejected", rejection: { code } });
				expect(asWorkspacePath).toMatchObject(asWorkingDirectory);
			}
		} finally {
			await rig.stop();
		}
	});

	test("files and git reach the phone through the bridge's own seam", async () => {
		const rig = await startCoreBridge();
		roots.push(rig.root);
		try {
			const phone = await rig.phone("phone");
			const info = accepted((await phone.ok("workspace.info", {})).result);
			expect(info).toMatchObject({ git: true });

			writeFileSync(join(rig.cwd, "notes.txt"), "from the mac\n");
			const read = accepted((await phone.ok("fs.read", { path: join(rig.cwd, "notes.txt") })).result);
			expect(read.content).toBe("from the mac\n");
			Bun.spawnSync(["git", "init", "-q", "-b", "trunk"], { cwd: rig.cwd });
			const status = accepted((await phone.ok("git.status", { cwd: rig.cwd })).result);
			expect(status).toMatchObject({ root: rig.cwd, branch: "trunk", untracked: ["notes.txt"] });
		} finally {
			await rig.stop();
		}
	});
});
