/**
 * The core with the bridge's real workspace behind it (the production path policy, git), for tests that drive
 * files and git over the contract. The policy allows the home and the temp
 * directory under test (`setup/test-isolation.ts`).
 */

import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Rejected, RejectionCode } from "../../contract";
import type { CoreOptions } from "../../core/core";
import { allowedBasePaths, resolveSecurePath } from "../../security";
import { workspaceHost } from "../../workspace/workspace-host";
import { type CoreRig, startCoreRig } from "./core-rig";

export function realWorkspace(): Pick<CoreOptions, "workspace"> {
	return { workspace: workspaceHost({ policy: resolveSecurePath, bases: allowedBasePaths() }) };
}

export function startWorkspaceRig(core: Partial<CoreOptions> = {}): Promise<CoreRig> {
	return startCoreRig({ core: { ...realWorkspace(), ...core } });
}

/** A new directory in the temp directory, canonical, as the path policy answers it. */
export function tempDirectory(prefix: string): string {
	return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Waits on real time for something another process causes, polling every few milliseconds. */
export async function eventually<T>(read: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(5);
	}
}

/** The result a workspace response carries, which must be accepted. */
export function accepted<R extends { status: "accepted" }>(result: R | Rejected): R {
	if (result.status === "rejected") throw new Error(`rejected: ${JSON.stringify(result.rejection)}`);
	return result;
}

/** The code a workspace response's result was rejected with, or undefined when it was accepted. */
export function rejectionCode(result: { status: string } | Rejected): RejectionCode | undefined {
	return "rejection" in result ? result.rejection.code : undefined;
}
