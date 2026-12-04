/**
 * The CLI's register of running processes (`<configRoot>/sessions/<pid>.json`) for tests that need a process holding a
 * session without starting a `claude`: a live stand-in process, and the entry CLI 2.1.336 writes for one (a terminal
 * REPL's fields unless `fields` say otherwise, as `integration/register_writers.test.ts` reads them from the real CLI).
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStart } from "../../../backends/claude-code/terminal/cli-processes";

export interface StandInClaude {
	readonly pid: number;
	/** Rewrites the entry with `fields` over the terminal's defaults, as the CLI does when its status changes. */
	write(fields?: object): Promise<void>;
	/** The entry removed, as the CLI removes it at exit, and the process ended. */
	end(): void;
}

export function registerEntry(configDir: string, pid: number): string {
	return join(configDir, "sessions", `${pid}.json`);
}

/** Writes the entry `pid` would have for `sessionId`. */
export async function writeRegisterEntry(
	configDir: string,
	pid: number,
	sessionId: string,
	fields: object = {},
): Promise<void> {
	mkdirSync(join(configDir, "sessions"), { recursive: true });
	const entry = {
		pid,
		sessionId,
		startedAt: Date.now(),
		procStart: await processStart(pid),
		version: "2.1.336",
		kind: "interactive",
		entrypoint: "cli",
		status: "busy",
		updatedAt: Date.now(),
		statusUpdatedAt: Date.now(),
		...fields,
	};
	writeFileSync(registerEntry(configDir, pid), JSON.stringify(entry));
}

/** A process that lives until `end`, holding `sessionId` in the register. */
export async function standInClaude(configDir: string, sessionId: string, fields: object = {}): Promise<StandInClaude> {
	const child = Bun.spawn(["sleep", "300"]);
	await writeRegisterEntry(configDir, child.pid, sessionId, fields);
	return {
		pid: child.pid,
		write: (next = {}) => writeRegisterEntry(configDir, child.pid, sessionId, next),
		end: () => {
			rmSync(registerEntry(configDir, child.pid), { force: true });
			child.kill();
		},
	};
}
