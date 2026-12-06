import {
	type ActionResult,
	type AgentBackend,
	HANDOFF_RELEASE_MS,
	type HandoffOffer,
	type HandoffResult,
	MAX_PATH_CHARS,
	type SessionRef,
	type TerminalResume,
} from "../contract";
import type { BackendRegistry } from "./backend-registry";
import { settled, within } from "./deadline";
import type { LiveSession } from "./live-session";
import type { CoreClock, CoreLog } from "./ports";
import { rejected } from "./results";
import type { SessionHub } from "./session-hub";

/** The whole handoff: the backend's offer, the session's close, and the backend's release within its own bound. */
export const HANDOFF_DEADLINE_MS = HANDOFF_RELEASE_MS + 3_000;

/** The most words a resume command has; an agent's own is a handful. */
const MAX_RESUME_ARGS = 64;
const MOVED = "This conversation goes on in a terminal on the Mac.";
const STAYED = "This conversation stays here: it could not move to a terminal on the Mac.";
const LATE = rejected("backend_error", "the backend did not let the session go in time");

export interface HandoffDeps {
	readonly registry: BackendRegistry;
	readonly hub: SessionHub;
	readonly clock: CoreClock;
	readonly log: CoreLog;
}

type Handoff = NonNullable<AgentBackend["handoff"]>;

/**
 * Lets a session go to a terminal (core README §27): refused `busy` while the core holds work of it, then the backend
 * decides with nothing changed; only once it accepts does the session's `OpenSession` close, the backend end its process
 * and the stream end with a notice that says how that went. Opens nothing, answers nothing.
 */
export async function handOff(deps: HandoffDeps, ref: SessionRef): Promise<HandoffResult> {
	const reached = await deps.registry.reach(ref.backend);
	if (!("backend" in reached)) return rejected("not_found", reached.missing);
	const { backend } = reached;
	const { handoff } = backend;
	if (handoff === undefined) return rejected("unsupported", `${backend.id} cannot continue a session in a terminal`);
	const until = deps.clock.now() + HANDOFF_DEADLINE_MS;
	return within(deps.clock, HANDOFF_DEADLINE_MS, letGo(deps, backend, handoff, ref, until), () => LATE);
}

/** Past `until` the answer has gone as `LATE`: nothing more is released, and a stream that ended says it stayed. */
async function letGo(
	deps: HandoffDeps,
	backend: AgentBackend,
	handoff: Handoff,
	ref: SessionRef,
	until: number,
): Promise<HandoffResult> {
	const refused = deps.hub.endable(ref);
	if (refused) return refused;
	const offered = await settled(() => handoff.call(backend, ref));
	if (!offered.ok) return failed(deps, backend, `handoff() threw: ${offered.thrown}`);
	const offer = offered.value;
	if (offer.status === "rejected") return offer;
	if (!resumable(offer.resume)) return failed(deps, backend, "handoff() offered no command a terminal can run");
	if (deps.clock.now() >= until) return LATE;
	const released = await deps.hub.end(
		ref,
		() => release(deps, backend, offer, until),
		(live, result) => farewell(live, result.status === "accepted" && deps.clock.now() < until),
	);
	return released.status === "accepted" ? { status: "accepted", ...offer.resume } : released;
}

async function release(
	deps: HandoffDeps,
	backend: AgentBackend,
	offer: HandoffOffer,
	until: number,
): Promise<ActionResult> {
	const left = until - deps.clock.now();
	if (left <= 0) return LATE;
	const asked = settled(() => offer.release());
	const released = await within(deps.clock, left, asked, () => undefined);
	if (released === undefined) return LATE;
	return released.ok ? released.value : failed(deps, backend, `release() threw: ${released.thrown}`);
}

function farewell(live: LiveSession, moved: boolean): void {
	live.inject({ type: "notice", level: "info", text: moved ? MOVED : STAYED });
}

function failed(deps: HandoffDeps, backend: AgentBackend, what: string) {
	deps.log.error(`[core] ${backend.id} ${what}`);
	return rejected("backend_error", "the backend failed to let the session go");
}

function resumable(resume: TerminalResume): boolean {
	if (typeof resume !== "object" || resume === null) return false;
	const { cwd, argv } = resume;
	const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH_CHARS;
	return text(cwd) && Array.isArray(argv) && argv.length > 0 && argv.length <= MAX_RESUME_ARGS && argv.every(text);
}
