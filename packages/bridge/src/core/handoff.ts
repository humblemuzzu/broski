import { type HandoffResult, MAX_PATH_CHARS, type SessionRef } from "../contract";
import type { BackendRegistry } from "./backend-registry";
import { settled, within } from "./deadline";
import type { ExternalInteractions } from "./external-interactions";
import type { CoreClock, CoreLog } from "./ports";
import { rejected } from "./results";
import type { SessionHub } from "./session-hub";

/** How long a backend may take to end its process of a session and say how a terminal resumes it. */
export const HANDOFF_DEADLINE_MS = 8_000;

/** The most words a resume command has; an agent's own is a handful. */
const MAX_RESUME_ARGS = 64;
/** The last thing a phone still viewing the session reads in it. */
const CONTINUED = "This conversation goes on in a terminal on the Mac.";

export interface HandoffDeps {
	readonly registry: BackendRegistry;
	readonly hub: SessionHub;
	readonly externals: ExternalInteractions;
	readonly clock: CoreClock;
	readonly log: CoreLog;
}

/**
 * Lets a session go to a terminal (core README §27): refused `busy` while the core holds work of it (keep-open, a
 * holder), else its stream ends with a notice and its `OpenSession` closes, then its backend ends the process it runs
 * for it and answers how a terminal resumes it. Opens nothing, answers nothing.
 */
export async function handOff(deps: HandoffDeps, ref: SessionRef): Promise<HandoffResult> {
	const reached = await deps.registry.reach(ref.backend);
	if (!("backend" in reached)) return rejected("not_found", reached.missing);
	const { backend } = reached;
	const { handoff } = backend;
	if (handoff === undefined) return rejected("unsupported", `${backend.id} cannot continue a session in a terminal`);
	const ended = await deps.hub.end(ref, (live) => {
		deps.externals.notify(live.ref, { level: "info", text: CONTINUED });
	});
	if (ended.status === "rejected") return ended;
	const asked = settled(() => handoff.call(backend, ref));
	const outcome = await within(deps.clock, HANDOFF_DEADLINE_MS, asked, () => undefined);
	if (outcome === undefined) return rejected("backend_error", "the backend did not let the session go in time");
	if (!outcome.ok) {
		deps.log.error(`[core] ${backend.id} handoff() threw: ${outcome.thrown}`);
		return rejected("backend_error", "the backend failed to let the session go");
	}
	const result = outcome.value;
	if (result.status === "rejected" || resumable(result)) return result;
	deps.log.error(`[core] ${backend.id} handoff() answered no command a terminal can run`);
	return rejected("backend_error", "the backend answered no command a terminal can run");
}

function resumable({ cwd, argv }: { readonly cwd: string; readonly argv: readonly string[] }): boolean {
	const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH_CHARS;
	return text(cwd) && Array.isArray(argv) && argv.length > 0 && argv.length <= MAX_RESUME_ARGS && argv.every(text);
}
