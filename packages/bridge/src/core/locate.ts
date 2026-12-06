import { type AgentBackend, SessionRef, type TerminalFacts } from "../contract";
import { settled, within } from "./deadline";
import type { CoreClock, CoreLog } from "./ports";

/** How long a backend may take to say which of its sessions a terminal's program runs. */
export const LOCATE_DEADLINE_MS = 5_000;

/**
 * The session a terminal's program runs, as the first backend that recognises it says (`AgentBackend.locate`), every
 * backend asked at once and in the registry's order. A backend that throws, takes too long or names a session that is
 * not one of its own counts as recognising nothing.
 */
export async function locateSession(
	backends: readonly AgentBackend[],
	facts: TerminalFacts,
	clock: CoreClock,
	log: CoreLog,
): Promise<SessionRef | undefined> {
	const answers = await Promise.all(backends.map((backend) => askBackend(backend, facts, clock, log)));
	return answers.find((answer) => answer !== undefined);
}

async function askBackend(
	backend: AgentBackend,
	facts: TerminalFacts,
	clock: CoreClock,
	log: CoreLog,
): Promise<SessionRef | undefined> {
	const { locate } = backend;
	if (locate === undefined) return undefined;
	const asked = settled(() => locate.call(backend, facts));
	const outcome = await within(clock, LOCATE_DEADLINE_MS, asked, () => undefined);
	if (outcome === undefined) return undefined;
	if (!outcome.ok) {
		log.error(`[core] ${backend.id} locate() threw: ${outcome.thrown}`);
		return undefined;
	}
	if (outcome.value === undefined) return undefined;
	const checked = SessionRef.safeParse(outcome.value);
	if (checked.success && checked.data.backend === backend.id) return checked.data;
	log.error(`[core] ${backend.id} locate() named no session of its own`);
	return undefined;
}
