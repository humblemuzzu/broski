/**
 * agy's recorded catalog probe (the short job of `plain-turn`) played to the bridge's own probe (`catalog/probe.ts`):
 * each model is selected in turn, and a context size agy reports is that of the model whose selection agy had not
 * answered yet when it reported it. A size agy reports once no selection is in flight, as it did after the probe's
 * `session/close`, belongs to no model.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { InitializeResult } from "../../../backends/antigravity/acp/frames";
import { catalogProbes } from "../../../backends/antigravity/catalog/probe";
import { ShortJobs } from "../../../backends/antigravity/jobs";
import { AnsweringAgy } from "../answering-agy";
import { INIT_1_5_24 } from "../backend-rig";
import type { Frame } from "../live/wire-log";
import { jobOf, recording } from "./recordings";
import { Replay } from "./replay";

const Params = z.object({
	value: z.string().optional(),
	update: z.object({ sessionUpdate: z.string(), size: z.number().optional() }).optional(),
});

/** The model of each size agy reported in `frames` while that model's selection waited for agy's answer. */
function sizesInFlight(frames: readonly Frame[]): Map<string, number> {
	const selecting = new Map<unknown, string>();
	const sizes = new Map<string, number>();
	for (const { from, message } of frames) {
		const params = Params.safeParse(message.params).data;
		if (from === "client" && message.method === "session/set_config_option" && params?.value !== undefined) {
			selecting.set(message.id, params.value);
		} else if (from === "agent" && message.method === undefined) selecting.delete(message.id);
		const size = params?.update?.sessionUpdate === "usage_update" ? params.update.size : undefined;
		const [model, other] = [...selecting.values()];
		if (size !== undefined && size > 0 && model !== undefined && other === undefined) sizes.set(model, size);
	}
	return sizes;
}

describe("agy's recorded catalog probe, on the bridge's probe", () => {
	test("a context size goes to the model being selected as agy reported it, and to none once no selection waits", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "broski-agy-catalog-")));
		try {
			const recorded = jobOf(recording("plain-turn", root));
			const replay = new Replay(recorded);
			const job = replay.process(await replay.request("initialize", InitializeResult));
			const probing = catalogProbes({ run: (read) => read(job) }).catalog(root);
			await replay.play(() => undefined);
			const probed = await probing;
			if (!probed.ok) throw new Error(probed.failure.message);
			const expected = sizesInFlight(recorded.frames);
			expect(expected.size).toBeGreaterThan(0);
			expect(new Map(probed.result.contextSizes)).toEqual(expected);
			const reported = recorded.frames.filter((frame) => JSON.stringify(frame.message).includes('"usage_update"'));
			expect(reported.length).toBeGreaterThan(expected.size);
			expect(replay.unrecorded()).toEqual([]);
			expect(replay.faults).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("the probe selecting the model it started on again", () => {
	/** protocol/v1/session-config-options, "Initial State", its model option */
	const models = (current: string) => [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: current,
			options: [
				{ value: "model-1", name: "Model 1" },
				{ value: "model-2", name: "Model 2" },
			],
		},
	];
	const sized = (size: number) => ({
		sessionId: "sess_probe",
		update: { sessionUpdate: "usage_update", used: 0, size },
	});

	test("gives a size agy reports meanwhile to that model, not to the one selected before it", async () => {
		const agy = new AnsweringAgy(
			{},
			{
				initialize: [INIT_1_5_24],
				"session/new": [
					{
						result: { sessionId: "sess_probe", configOptions: models("model-1") },
						updates: [
							{
								sessionId: "sess_probe",
								update: { sessionUpdate: "available_commands_update", availableCommands: [] },
							},
						],
					},
				],
				"session/set_config_option": [
					{ result: { configOptions: models("model-2") } },
					{ result: { configOptions: models("model-1") }, updates: [sized(1_048_576)] },
				],
				"session/close": [{ result: {} }],
			},
		);
		const jobs = new ShortJobs(agy.launch, { name: "broski", version: "0.0.0-test" }, () => undefined);
		try {
			const probed = await catalogProbes(jobs).catalog("/");
			if (!probed.ok) throw new Error(probed.failure.message);
			expect(new Map(probed.result.contextSizes)).toEqual(new Map([["model-1", 1_048_576]]));
		} finally {
			await jobs.dispose();
		}
	});
});
