/**
 * Every test here runs the real `agy` on the user's own signed-in account in an isolated temp profile (`profile.ts`).
 * Each kind is opt-in: `BROSKI_TEST_AGY=1` (live suite, conformance), `BROSKI_TEST_AGY_TERMINAL=1` too for the
 * terminal clash, and `BROSKI_AGY_RECORD=1` for the recorder.
 */

export interface Gate {
	readonly runs: boolean;
	readonly why: string;
}

export function gateOf(flag: string, env: Readonly<Record<string, string | undefined>>): Gate {
	if (env[flag] !== "1") return { runs: false, why: `opt-in: ${flag}=1` };
	return { runs: true, why: "" };
}

export const LIVE = gateOf("BROSKI_TEST_AGY", process.env);
export const TERMINAL = LIVE.runs ? gateOf("BROSKI_TEST_AGY_TERMINAL", process.env) : LIVE;
export const RECORD = gateOf("BROSKI_AGY_RECORD", process.env);

export function gated(title: string, gate: Gate): string {
	return gate.runs ? title : `${title} (skipped: ${gate.why})`;
}

/** A turn after `session/load` can run two model steps, so give slow responses generous headroom. */
export const TURN_MS = 300_000;
const BESIDES_TURNS_MS = 120_000;
/** Each backend's stop ladder, with room to spare (`live-test.ts`). */
export const ENDING_MS = 30_000;

export function testMs(turns: number): number {
	return turns * TURN_MS + BESIDES_TURNS_MS;
}
