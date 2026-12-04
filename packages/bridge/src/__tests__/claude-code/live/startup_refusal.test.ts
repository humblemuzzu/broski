/**
 * A CLI that refuses to start, on the real CLI: the open or the prompt that started it is rejected in the phone's
 * words, and nothing of the refused start reaches the session (D1).
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INITIALIZE_TIMEOUT_MS } from "../../../backends/claude-code/process/startup-wait";
import { FakeQuery } from "../helpers/fake-query";
import { expectNoOrphans } from "../spike/rig/orphans";
import { cliPidsOf } from "./helpers/cli-process";
import { flush, promptOf, tempProject } from "./helpers/fake-host";
import { fakeRig, realRig } from "./helpers/rig";

expectNoOrphans();

const CLI_TEST_MS = 30_000;

function transcriptOf(configDir: string, sessionId: string): string {
	const projects = join(configDir, "projects");
	for (const project of readdirSync(projects)) {
		if (readdirSync(join(projects, project)).includes(`${sessionId}.jsonl`))
			return join(projects, project, `${sessionId}.jsonl`);
	}
	throw new Error(`no transcript for ${sessionId}`);
}

async function ended(sessionId: string): Promise<void> {
	for (let wait = 0; wait < 200 && cliPidsOf(sessionId).length > 0; wait++) await Bun.sleep(25);
	await flush();
}

describe("a CLI that refuses to start", () => {
	test(
		"rejects the open in the phone's words, and leaves no session hosted or owned, and no process",
		async () => {
			const rig = realRig([]);
			const started: string[] = [];
			const { sdk } = rig.services;
			const query = sdk.query.bind(sdk);
			sdk.query = (params) => {
				started.push(params.options.sessionId ?? "");
				return query(params);
			};
			try {
				const file = join(rig.home.configDir, ".claude.json");
				writeFileSync(file, "{ broken");
				const opened = await rig.live.open(
					{ kind: "new", options: { cwd: rig.home.projectDir } },
					{ emit: () => undefined },
				);
				expect(opened).toEqual({
					status: "rejected",
					rejection: {
						code: "backend_error",
						message: `Claude Code will not start: its configuration file ${file} is not valid JSON. Fix the JSON in that file, or move it aside to start with default settings.`,
					},
				});
				const [sessionId] = started;
				if (sessionId === undefined || started.length !== 1) throw new Error(`started ${started.length} CLIs`);
				expect(rig.live.isHosted(sessionId)).toBe(false);
				expect(cliPidsOf(sessionId)).toEqual([]);
				expect(rig.ownership.claimed).toEqual([]);
			} finally {
				await rig.dispose();
			}
		},
		CLI_TEST_MS,
	);

	test(
		"rejects the prompt that restarts a session whose file is gone as not_found, and shows no turn",
		async () => {
			const rig = realRig([{ text: ["first"] }]);
			try {
				const live = await rig.openNew(rig.home.projectDir);
				await live.run("hello");
				const [pid] = cliPidsOf(live.ref.sessionId);
				if (pid === undefined) throw new Error("no CLI process found");
				rmSync(transcriptOf(rig.home.configDir, live.ref.sessionId));
				process.kill(pid, "SIGKILL");
				await ended(live.ref.sessionId);
				const mark = live.recorder.items.length;
				expect(await live.control.prompt(promptOf("are you there?"))).toEqual({
					status: "rejected",
					rejection: { code: "not_found", message: "This conversation's file is missing or cannot be read right now." },
				});
				await flush();
				expect(live.recorder.items.slice(mark)).toEqual([]);
				expect(rig.server.mainRequests()).toHaveLength(1);
				expect(cliPidsOf(live.ref.sessionId)).toEqual([]);
			} finally {
				await rig.dispose();
			}
		},
		CLI_TEST_MS,
	);

	test("that never answers initialize is closed, and the open rejected, once the bound passes", async () => {
		const project = tempProject();
		const hung = new FakeQuery({ initializationResult: () => new Promise(() => undefined) });
		const rig = fakeRig([hung]);
		try {
			const opening = rig.live.open({ kind: "new", options: { cwd: project.dir } }, { emit: () => undefined });
			await flush();
			rig.clock.advance(INITIALIZE_TIMEOUT_MS);
			expect(await opening).toEqual({
				status: "rejected",
				rejection: {
					code: "backend_error",
					message: "Claude Code could not start: Claude Code did not answer in time",
				},
			});
			expect(hung.closed).toBe(true);
			expect(rig.clock.pending).toBe(0);
		} finally {
			await rig.dispose();
			project.remove();
		}
	});
});
