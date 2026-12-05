/**
 * Adapter README D7 on the real CLI: an "always allow" answered from the phone makes Claude Code write the rule into the
 * project's `.claude/settings.local.json`, which the config watch sees, and the catalogue stays: an allow rule lists no
 * model, command or mode, so the phone is not told to read its lists again and no probe is started.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CatalogRecorder, Rig } from "../../../contract/testing/conformance-harness";
import { ClaudeCodeConformanceDriver } from "../conformance/driver";
import { ClaudeWorld } from "../conformance/world";
import { CLI_TEST_MS } from "./rig";

const WAIT_MS = 20_000;
/** Past the config watch's debounce (300 ms), with room for the OS to deliver the write. */
const SETTLE_MS = 1_000;

let world: ClaudeWorld;
let rig: Rig;
let catalog: CatalogRecorder;

beforeAll(async () => {
	catalog = new CatalogRecorder(WAIT_MS);
	world = await ClaudeWorld.create({ catalog });
	rig = new Rig(world.backend, new ClaudeCodeConformanceDriver(world, WAIT_MS), catalog, WAIT_MS);
});

afterAll(async () => {
	await rig.backend.dispose();
	const escapes = world.escapes();
	await world.dispose();
	expect(escapes).toEqual([]);
});

describe("an always-allow answered from the phone", () => {
	test(
		"is written by the CLI into the project's local settings and leaves the catalogue as it was",
		async () => {
			const live = await rig.openNew();
			world.router.script(live.ref.sessionId, [
				{ toolCalls: [{ name: "Bash", args: { command: "echo hi > out.txt", description: "Say hi" } }] },
				{ text: ["Done."] },
			]);
			await Bun.sleep(SETTLE_MS);
			const before = catalog.items.length;
			const mark = live.recorder.items.length;
			expect((await live.prompt("say hi")).status).toBe("accepted");
			const { interaction } = await live.waitFor("interaction_requested", () => true, mark);
			const always =
				interaction.request.kind === "tool_permission"
					? interaction.request.options.find((option) => option.scope === "always")
					: undefined;
			if (always === undefined) throw new Error("the CLI suggested no always-allow");
			const reply = { kind: "tool_permission" as const, optionId: always.id, grantIds: [] };
			expect((await live.control.answer({ interactionId: interaction.id, reply })).status).toBe("accepted");
			expect((await live.runAfter(mark)).outcome.kind).toBe("completed");
			await Bun.sleep(SETTLE_MS);

			const local = join(world.home.projectDir, ".claude", "settings.local.json");
			expect(JSON.parse(readFileSync(local, "utf8")).permissions.allow).toContain("Bash(echo hi *)");
			expect(catalog.items.slice(before).filter((event) => event.type === "catalog_invalidated")).toEqual([]);
		},
		CLI_TEST_MS,
	);
});
