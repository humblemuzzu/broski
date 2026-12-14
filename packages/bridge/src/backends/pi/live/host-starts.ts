/**
 * What a host starts from: a new holder with a new `pi` on the session's file (`pi --session <file>`, pi-coding-agent
 * 1.10.0 `docs/cli.md`) and the bridge's extension (`-e`), or the holder an earlier bridge left running, taken over.
 */

import { attachHolder as attachTo, holderDirFor, holderGone } from "../../../adapter-kit/holder/holders";
import { endLeftAgent } from "../../../adapter-kit/holder/left-agent";
import { HolderLink, type HolderSetup } from "../../../adapter-kit/holder/link";
import type { HelloFrame } from "../../../adapter-kit/holder/protocol";
import { rejected } from "../../../adapter-kit/rejections";
import { EXIT_AFTER_TERM_MS, STOP_BUDGET_MS } from "../../../adapter-kit/stdio-child";
import type { Rejected, SessionId } from "../../../contract";
import { readMeta } from "../holder/holders";
import { HOLDER_VERSION } from "../holder/protocol";
import { ensureHostExtension, PROMPT_NOTE_FLAG } from "../host/install";
import { childEnv, type PiInstall } from "../pi-install";
import type { SessionStore } from "../ports";
import { UNASKED_STOP_AFTER_EOF_MS } from "../rpc/child";
import type { HostStart } from "./host-environment";
import { factsOf } from "./hosted-session";

export interface HostStartDeps {
	readonly install: PiInstall;
	readonly hostDir: string;
	readonly holders: HolderSetup;
	readonly store: SessionStore;
	readonly now: () => number;
}

export interface Attached {
	readonly link: HolderLink;
	readonly hello: HelloFrame;
}

/** The session's file and directory, as `pi` is started on them. */
export interface Target {
	readonly sessionId: SessionId;
	readonly cwd: string;
	readonly file: string;
	readonly lastEntryId: string | null;
}

/** A new holder, started and attached, with its `pi` on `target`. */
export async function launchedStart(
	deps: HostStartDeps,
	target: Target,
	rest: Pick<HostStart, "permissions" | "facts">,
): Promise<HostStart | Rejected> {
	const { cli } = deps.install;
	if (!cli.found) return rejected("backend_error", cli.reason);
	const extension = ensureHostExtension(deps.hostDir);
	if ("problem" in extension) return rejected("backend_error", extension.problem);
	const launched = await HolderLink.launch(deps.holders, {
		version: HOLDER_VERSION,
		sessionId: target.sessionId,
		file: target.file,
		cwd: target.cwd,
		cliPath: cli.path,
		args: hostArgs(deps.install, target.file, extension.path),
		env: childEnv(deps.install),
		extension: extension.hash,
	});
	if (typeof launched === "string") return rejected("backend_error", `the session could not be started: ${launched}`);
	return { ...target, ...rest, transport: (sink) => launched.link.start(sink) };
}

/**
 * `pi --session <file> -e <extension>`, and the note for the end of its system prompt as the extension's flag. Not Pi's
 * own `--append-system-prompt`: given on the command line, that replaces the user's `APPEND_SYSTEM.md`
 * (pi-coding-agent 1.10.0 `dist/core/resource-loader.js:503-507`).
 */
export function hostArgs(install: PiInstall, file: string, extension: string): string[] {
	const note = install.appendSystemPrompt;
	return ["--session", file, "-e", extension, ...(note === undefined ? [] : [`--${PROMPT_NOTE_FLAG}=${note}`])];
}

/** The longest a holder takes to stop its `pi`: Pi's bound on saving a refresh, then the rest of the ladder. */
const HOLDER_STOP_MS = UNASKED_STOP_AFTER_EOF_MS + STOP_BUDGET_MS;

/**
 * What to do about a holder stopping its `pi`, which takes no more input: `wait` until it is gone, so the session can
 * start anew (an open, a revive, a lost socket's takeover); `skip` it, as nothing to take over (a bridge's start, which
 * no read may wait on for a stop's length).
 */
export type WhileStopping = "wait" | "skip";

/**
 * The holder of `sessionId`, attached; undefined when none runs (`attachHolder` of the kit), its `pi` ended if it
 * outlived its holder (`endLeftAgent`). One that does not greet may still run `pi` on the file, so the session is
 * refused rather than started a second time; so is one still stopping its `pi` past the longest stop.
 */
export async function attachHolder(
	holders: HolderSetup,
	sessionId: SessionId,
	whileStopping: WhileStopping,
): Promise<Attached | Rejected | undefined> {
	const dir = holderDirFor(holders.root, sessionId);
	if (dir === undefined) return undefined;
	const left = readMeta(dir);
	const attached = await attachTo(dir, (hello) => hello.version === HOLDER_VERSION && hello.sessionId === sessionId);
	if (attached === "silent") return rejected("busy", "the session's Pi is running but not answering yet; try again");
	if (attached === "stopping") {
		if (whileStopping === "skip" || (await holderGone(dir, HOLDER_STOP_MS))) return undefined;
		return rejected("busy", "the session's Pi is still shutting down; try again in a few seconds");
	}
	if (attached === undefined && left?.piPid !== undefined && left.agentStart !== undefined) {
		await endLeftAgent(left.piPid, left.agentStart, EXIT_AFTER_TERM_MS);
	}
	return attached;
}

/** A host over a holder's `pi`: the session as the store reads it, and what the holder's replay needs. */
export async function adoptedStart(
	deps: HostStartDeps,
	sessionId: SessionId,
	{ link, hello }: Attached,
): Promise<HostStart | Rejected> {
	const stored = await deps.store.locate(sessionId);
	if ("status" in stored) return stored;
	const { cwd } = stored;
	if (cwd === undefined) return rejected("not_found", "the session records no working directory");
	const facts = await deps.store.facts(stored);
	if ("status" in facts) return facts;
	const recent = await deps.store.recent(stored);
	if ("status" in recent) return recent;
	const extension = ensureHostExtension(deps.hostDir);
	return {
		cwd,
		file: stored.path,
		lastEntryId: facts.lastEntryId,
		transport: (sink) => link.start(sink),
		permissions: facts.permissions,
		facts: factsOf(stored, cwd, facts, deps.now()),
		adoption: {
			seed: recent.entries,
			prompts: recent.prompts,
			truncated: hello.truncated,
			retiring: !("hash" in extension) || extension.hash !== hello.frame.extension,
			...(hello.runStartedAt !== undefined && { runStartedAt: hello.runStartedAt }),
		},
	};
}
