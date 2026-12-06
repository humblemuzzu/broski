import { type AgentBackend, type Located, SessionRef, type TerminalFacts } from "../contract";
import { settled, within } from "./deadline";
import type { CoreClock, CoreLog } from "./ports";

/** How long a backend may take to say which of its sessions a terminal's program runs. */
export const LOCATE_DEADLINE_MS = 5_000;

/**
 * The session a terminal's program runs, as the first backend that recognises it says (`AgentBackend.locate`), every
 * backend asked at once and in the registry's order. When none names a session, the answer is `"unknown"` if any
 * backend could not tell: it said so, threw, took too long, or answered what is no session of its own.
 */
export async function locateSession(
	backends: readonly AgentBackend[],
	facts: TerminalFacts,
	clock: CoreClock,
	log: CoreLog,
): Promise<Located> {
	const answers = await Promise.all(backends.map((backend) => askBackend(backend, facts, clock, log)));
	const session = answers.find((answer) => answer !== undefined && answer !== "unknown");
	if (session !== undefined) return session;
	return answers.includes("unknown") ? "unknown" : undefined;
}

async function askBackend(
	backend: AgentBackend,
	facts: TerminalFacts,
	clock: CoreClock,
	log: CoreLog,
): Promise<Located> {
	const { locate } = backend;
	if (locate === undefined) return undefined;
	const asked = settled(() => locate.call(backend, facts));
	const outcome = await within(clock, LOCATE_DEADLINE_MS, asked, () => undefined);
	if (outcome === undefined) return "unknown";
	if (!outcome.ok) {
		log.error(`[core] ${backend.id} locate() threw: ${outcome.thrown}`);
		return "unknown";
	}
	if (outcome.value === undefined || outcome.value === "unknown") return outcome.value;
	const checked = SessionRef.safeParse(outcome.value);
	if (checked.success && checked.data.backend === backend.id) return checked.data;
	log.error(`[core] ${backend.id} locate() named no session of its own`);
	return "unknown";
}
