/**
 * A terminal turn short enough to go busy and back to idle between two reads of the CLI's register: the register never
 * shows it under way, so only the transcript says a run began, and the run must still end once the file is written.
 */

import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SinkRecord } from "../../../contract";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";
import { assistant, prompt, text } from "./lines";
import { type StandInClaude, standInClaude } from "./register";
import { terminalRig } from "./rig";

const SESSION = "6b1f3c0e-2a4d-4e8f-9b7a-1c2d3e4f5a6b";
let home: ClaudeHome | undefined;
let terminal: StandInClaude | undefined;

afterEach(() => {
	terminal?.end();
	home?.cleanup();
	terminal = undefined;
	home = undefined;
});

const finished = (records: readonly SinkRecord[]) => records.some((record) => record.event.type === "run_finished");

test("a turn the register never showed under way ends once its lines are written", async () => {
	home = createClaudeHome();
	const dir = join(home.configDir, "projects", "-tmp-project");
	mkdirSync(dir, { recursive: true });
	const transcript = join(dir, `${SESSION}.jsonl`);
	writeFileSync(transcript, "");
	terminal = await standInClaude(home.configDir, SESSION, { status: "idle" });
	const rig = terminalRig(home);
	await rig.watch.start();
	try {
		const opened = await rig.open(SESSION);
		if (opened.status !== "accepted") throw new Error("open refused");
		for (const line of [prompt("hi"), assistant("msg_1", text("hello"), { index: 0 })]) {
			appendFileSync(transcript, `${JSON.stringify(line)}\n`);
		}
		await rig.waitFor((records) => records.some((record) => record.event.type === "run_started"), 5_000);
		await rig.waitFor(finished, 5_000);
		const ended = rig.records.find((record) => record.event.type === "run_finished");
		expect(ended?.event).toMatchObject({ outcome: { kind: "completed" } });
		await opened.session.close();
	} finally {
		await rig.watch.dispose();
	}
}, 15_000);
