/**
 * What a host of a session on disk starts from: its folder, the model and mode it opens in, and where its chain stood
 * before the host, whether the host resumes the session or takes over the CLI a holder kept running on it (D32).
 */

import { statSync } from "node:fs";
import { isRejected, rejected } from "../../../adapter-kit/rejections";
import { emptySnapshot, type Rejected, type SessionId, type SessionSnapshot } from "../../../contract";
import type { HeldSettings } from "../holder/records";
import { isPermissionMode, PERMISSIONS_AXIS, permissionSettings } from "../permission-modes";
import type { LiveDeps } from "../ports/deps";
import type { LiveOverlay, StoredSession } from "../ports/store";
import type { Held } from "./holder-starts";
import type { HostStart } from "./host-types";

/**
 * `held`: the chain is cut where the run under way began, before the send it began with, so what that run wrote is the
 * run's and not history yet; the session opens in what its CLI is set to, which no launch here sets.
 */
export async function storedStart(
	deps: LiveDeps,
	overlay: LiveOverlay,
	sessionId: SessionId,
	held?: Held,
): Promise<HostStart | Rejected> {
	const stored = await deps.store.locate(sessionId);
	if (isRejected(stored)) return stored;
	const cwd = stored.cwd;
	if (cwd === undefined) return rejected("not_found", "the session records no working directory");
	if (!isDirectory(cwd)) return rejected("not_found", `the session's working directory ${cwd} no longer exists`);
	const snapshot = await existingSnapshot(deps, overlay, stored, held?.hello.settings ?? {});
	const tail = await deps.store.lastChainUuid(sessionId, held?.hello.runPrompt);
	return {
		sessionId,
		cwd,
		resume: true,
		snapshot,
		tail: typeof tail === "object" && tail !== null ? undefined : tail,
		...(held !== undefined && { held }),
	};
}

async function existingSnapshot(
	deps: LiveDeps,
	overlay: LiveOverlay,
	stored: StoredSession,
	cli: HeldSettings,
): Promise<SessionSnapshot> {
	const found = await deps.store.get(stored.sessionId, overlay);
	const recorded = cli.model ?? (found.status === "accepted" ? found.summary.modelId : undefined);
	const [listed, permissions] = await Promise.all([
		recorded !== undefined && stored.cwd !== undefined
			? deps.catalogue.listedModelId(stored.cwd, recorded)
			: Promise.resolve(undefined),
		permissionSettings(deps.services.sdk, stored.cwd, deps.services.mayBypassPermissions),
	]);
	const modelId = listed ?? recorded;
	const mode =
		cli.permissionMode !== undefined && isPermissionMode(cli.permissionMode) ? cli.permissionMode : undefined;
	return {
		...emptySnapshot(),
		modes: [{ axis: PERMISSIONS_AXIS, value: mode ?? permissions.defaultMode }],
		...(modelId !== undefined && { modelId }),
		...(cli.effort !== undefined && { thinking: cli.effort }),
	};
}

export function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}
