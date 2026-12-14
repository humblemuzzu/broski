/**
 * The catalog of a directory as the real `pi` reports it (`catalog/`): its models with what Pi knows of them, its
 * commands, the backend's status, a cache that starts no `pi` while nothing it was read from changed, and reads that
 * leave the agent directory and the project as they found them.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { compareVersions } from "../../adapter-kit/cli-version";
import { createPiParts, piBackendOf } from "../../backends/pi/backend";
import { probeCatalog } from "../../backends/pi/catalog/probe";
import { managedToolsProblem } from "../../backends/pi/managed-tools";
import { CHECKED_PI_VERSION, MIN_PI_VERSION } from "../../backends/pi/pi-install";
import { BackendStatus, type CommandSummary, type ModelSummary, type StatusIssue } from "../../contract";
import { LiveRig } from "./helpers/live-rig";
import { HOLDER_COMMAND, MODELS, PI_BIN, piBinIsAtLeast, wireIdOf } from "./helpers/pi-world";
import { useWatchdog } from "./helpers/use-watchdog";
import { until } from "./host_rig";

useWatchdog();

let t: LiveRig | undefined;

afterEach(async () => {
	await t?.dispose();
	t = undefined;
});

async function models(rig: LiveRig): Promise<Map<string, ModelSummary>> {
	const listed = await rig.backend.listModels(rig.cwd);
	if (listed.status === "rejected") throw new Error(listed.rejection.message);
	return new Map(listed.models.map((model) => [model.id, model]));
}

async function commands(rig: LiveRig): Promise<CommandSummary[]> {
	const listed = await rig.backend.listCommands({ cwd: rig.cwd });
	if (listed.status === "rejected") throw new Error(listed.rejection.message);
	return listed.commands;
}

/** Every file under `root` with its size and modification time. */
function tree(root: string): string[] {
	return readdirSync(root, { recursive: true, encoding: "utf8" })
		.map((name) => join(root, name))
		.filter((path) => statSync(path).isFile())
		.map((path) => `${relative(root, path)} ${statSync(path).size} ${statSync(path).mtimeMs}`)
		.sort();
}

describe("the models", () => {
	test("are every model Pi can run, under its wire id, with Pi's facts and thinking levels", async () => {
		t = await LiveRig.create();
		const listed = await models(t);
		expect([...listed.keys()]).toEqual(Object.values(MODELS).map(wireIdOf));
		expect(listed.get(wireIdOf(MODELS.reasoner))).toMatchObject({
			displayName: "Scripted Reasoner",
			providerId: "scripted",
			isDefault: true,
			inputModalities: ["text", "image"],
		});
		expect(listed.get(wireIdOf(MODELS.blind))?.inputModalities).toEqual(["text"]);
		const levels = (id: string) => listed.get(wireIdOf(id))?.thinking.options.map((option) => option.value);
		expect(levels(MODELS.reasoner)).toContain("off");
		expect(levels(MODELS.noOff)).not.toContain("off");
		expect(levels(MODELS.noOff)?.length).toBeGreaterThan(0);
		expect(levels(MODELS.plain)).toEqual([]);
		expect([...listed.values()].filter((model) => model.isDefault)).toHaveLength(1);
	});

	test("a model taken out of models.json is gone from the next listing", async () => {
		t = await LiveRig.create();
		expect((await models(t)).has(wireIdOf(MODELS.tiny))).toBe(true);
		const path = join(t.world.env.agentDir, "models.json");
		const config = JSON.parse(readFileSync(path, "utf8"));
		config.providers.scripted.models = config.providers.scripted.models.filter(
			(model: { id: string }) => model.id !== MODELS.tiny,
		);
		writeFileSync(path, JSON.stringify(config));
		expect((await models(t)).has(wireIdOf(MODELS.tiny))).toBe(false);
	});

	test("a provider's labels are the models' descriptions, listed in the provider's order whatever their ranks", async () => {
		t = await LiveRig.create();
		const extensions = join(t.world.env.agentDir, "extensions");
		mkdirSync(extensions, { recursive: true });
		writeFileSync(join(extensions, "labelled-provider.ts"), LABELLED_PROVIDER);
		const labelled = [...(await models(t)).values()].filter((model) => model.providerId === "labelled");
		expect(labelled.map(({ id, description }) => ({ id, description }))).toEqual([
			{ id: "labelled/cached", description: "hf cache" },
			{ id: "labelled/preset", description: "preset" },
			{ id: "labelled/plain", description: undefined },
		]);
		expect(labelled[2]).not.toHaveProperty("description");
	});
});

/** A provider as llama.cpp's registers one: entries labelled by where they come from, a cached copy ranked lower. */
const LABELLED_PROVIDER = `
const model = (id, extra) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
	...extra,
});
export default function (pi) {
	pi.registerProvider("labelled", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "unused",
		api: "openai-completions",
		models: [model("cached", { label: "hf cache", rank: 1 }), model("preset", { label: "preset" }), model("plain", {})],
	});
}
`;

describe("the commands", () => {
	test("are Pi's templates, skills and extension commands, by kind, and never the bridge's own", async () => {
		t = await LiveRig.create();
		const skill = join(t.world.env.agentDir, "skills", "tidy");
		mkdirSync(skill, { recursive: true });
		writeFileSync(join(skill, "SKILL.md"), "---\nname: tidy\ndescription: Tidy up\n---\nPut every file away.\n");
		const listed = await commands(t);
		const byId = new Map(listed.map((command) => [command.id, command]));
		expect(byId.get("prompt:drv-template")).toMatchObject({ kind: "prompt", name: "drv-template" });
		expect(byId.get("ext:drv-ask")).toMatchObject({ kind: "command", name: "drv-ask" });
		expect([...byId.values()].some((command) => command.kind === "skill" && command.name.endsWith("tidy"))).toBe(true);
		expect(listed.some((command) => command.name === "broski-host")).toBe(false);
		expect(new Set(listed.map((command) => command.id)).size).toBe(listed.length);
	});
});

describe("the cache", () => {
	test("starts no pi while nothing the catalog was read from changed, and one once something did", async () => {
		t = await LiveRig.create();
		await models(t);
		const probes = t.world.probes();
		await commands(t);
		await models(t);
		expect(t.world.probes()).toBe(probes);

		writeFileSync(join(t.world.env.agentDir, "prompts", "fresh.md"), "---\ndescription: new\n---\nnew\n");
		expect((await commands(t)).some((command) => command.id === "prompt:fresh")).toBe(true);
		expect(t.world.probes()).toBe(probes + 1);
	});

	test("a dispose while a probe runs ends its pi before it returns, and the read fails", async () => {
		t = await LiveRig.create();
		const probes = t.world.probes();
		const reading = t.backend.listModels(t.cwd);
		await until(() => t?.world.probes() === probes + 1, "the probe starts");
		await t.backend.dispose();
		expect(t.world.probesRunning()).toBe(0);
		expect(await reading).toMatchObject({ status: "rejected" });
	});
});

describe("reading the catalog", () => {
	// Any `pi` writes an empty `auth.json` and `models-store.json` at its first start (pi-coding-agent 1.10.0, as this test shows).
	test("models, status and commands leave the project as they found it, and the agent directory but for Pi's own first files", async () => {
		t = await LiveRig.create();
		const { agentDir } = t.world.env;
		const before = [tree(agentDir), tree(t.cwd)];
		await models(t);
		await commands(t);
		expect(BackendStatus.safeParse(await t.backend.status()).success).toBe(true);
		const firstFiles = ["auth.json", "models-store.json"];
		const after = tree(agentDir).filter((line) => !firstFiles.some((name) => line.startsWith(`${name} `)));
		expect([after, tree(t.cwd)]).toEqual(before);
		for (const name of firstFiles) expect(JSON.parse(readFileSync(join(agentDir, name), "utf8"))).toEqual({});
	});
});

describe("the status", () => {
	test("with a model to run, Pi is installed, signed in and usable, with its version and nothing to report", async () => {
		t = await LiveRig.create();
		const status = await t.backend.status();
		expect(status).toMatchObject({ installed: true, auth: "signed_in", usable: true });
		expect(status.version).toMatch(/^\d+\.\d+\.\d+/);
		const newer = compareVersions(status.version ?? "", CHECKED_PI_VERSION) > 0;
		const { agentDir } = t.world.env;
		const tools = managedToolsProblem({ cli: { found: true, path: PI_BIN }, env: t.world.env.env(), agentDir });
		const expected: StatusIssue[] = [];
		if (newer) expected.push({ severity: "warning", message: expect.stringContaining("newer than") });
		if (tools !== undefined) expected.push({ severity: "warning", message: tools });
		expect(status.issues).toEqual(expected);
	});

	test("with no model to run, Pi is signed out and not usable, and says what to do", async () => {
		t = await LiveRig.create();
		writeFileSync(join(t.world.env.agentDir, "models.json"), JSON.stringify({ providers: {} }));
		const status = await t.backend.status();
		expect(status).toMatchObject({ installed: true, auth: "signed_out", usable: false });
		expect(status.issues.map((issue) => issue.message).join("\n")).toContain("/login");
	});

	test.skipIf(!piBinIsAtLeast("1.7.0"))(
		"a models.json Pi cannot read is reported in Pi's own words, not as a missing sign-in",
		async () => {
			t = await LiveRig.create();
			const path = join(t.world.env.agentDir, "models.json");
			const config = JSON.parse(readFileSync(path, "utf8"));
			for (const provider of Object.values<{ models: object[] }>(config.providers)) {
				provider.models = provider.models.map((model) => ({ ...model, contextWindow: "32000" }));
			}
			writeFileSync(path, JSON.stringify(config));
			const status = await t.backend.status();
			expect(status).toMatchObject({ installed: true, auth: "signed_out", usable: false });
			const errors = status.issues.filter((issue) => issue.severity === "error").map((issue) => issue.message);
			expect(errors).toHaveLength(1);
			expect(errors[0]).toContain("models.json error: Invalid models.json schema:");
			expect(errors[0]).toContain("contextWindow: must be number");
			expect(errors[0]).toContain(`File: ${path}`);
			expect(errors[0]).not.toContain("/login");

			const auth = { anthropic: { type: "api_key", key: "sk-test" } };
			writeFileSync(join(t.world.env.agentDir, "auth.json"), JSON.stringify(auth));
			const signedIn = await t.backend.status();
			expect(signedIn).toMatchObject({ auth: "signed_in", usable: true });
			expect(signedIn.issues.filter((issue) => issue.message.includes("models.json"))).toEqual([
				{ severity: "warning", message: expect.stringContaining("contextWindow: must be number") },
			]);
		},
	);

	test.skipIf(!piBinIsAtLeast("1.7.0"))(
		"Pi's models.json message ends with Pi's own lines: what an extension prints after it is not part of it",
		async () => {
			t = await LiveRig.create();
			const { agentDir } = t.world.env;
			writeFileSync(join(agentDir, "models.json"), "{ not json");
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }));
			const extensions = join(agentDir, "extensions");
			mkdirSync(extensions, { recursive: true });
			writeFileSync(
				join(extensions, "says-hello.ts"),
				'export default function (pi) { pi.on("session_start", () => console.error("says-hello is ready")); }\n',
			);
			const status = await t.backend.status();
			const warnings = status.issues.filter((issue) => issue.message.includes("models.json"));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]?.message).toStartWith("models.json error: Failed to parse models.json:");
			expect(warnings[0]?.message).toEndWith(`File: ${join(agentDir, "models.json")}`);
		},
	);

	/** The status of a backend whose `pi` only prints `version`. */
	async function statusOfPiPrinting(rig: LiveRig, version: string): Promise<BackendStatus> {
		const pi = join(rig.world.env.root, `pi-${version}`);
		writeFileSync(pi, `#!/bin/sh\necho ${version}\n`);
		chmodSync(pi, 0o755);
		const parts = createPiParts(
			{ catalog: { emit: () => {} } },
			{
				install: { cli: { found: true, path: pi }, env: rig.world.env.env(), agentDir: rig.world.env.agentDir },
				hostDir: join(rig.world.env.root, `host-${version}`),
				holders: { root: rig.world.holdersRoot, command: HOLDER_COMMAND },
			},
		);
		const backend = piBackendOf(parts);
		try {
			return await backend.status();
		} finally {
			await backend.dispose();
		}
	}

	test("a pi older than the oldest this bridge runs as intended is a warning naming both versions", async () => {
		t = await LiveRig.create();
		const status = await statusOfPiPrinting(t, "1.4.0");
		const warning = status.issues.find((issue) => issue.message.includes("1.4.0"));
		expect(warning).toMatchObject({ severity: "warning" });
		expect(warning?.message).toContain(MIN_PI_VERSION);
	});

	test("a pi newer than the one this bridge was checked against is a warning naming both versions", async () => {
		t = await LiveRig.create();
		const status = await statusOfPiPrinting(t, "99.0.0");
		const warning = status.issues.find((issue) => issue.message.includes("99.0.0"));
		expect(warning).toMatchObject({ severity: "warning" });
		expect(warning?.message).toContain(CHECKED_PI_VERSION);
		const checked = await statusOfPiPrinting(t, CHECKED_PI_VERSION);
		expect(checked.issues.some((issue) => issue.message.includes("newer than"))).toBe(false);
	});

	test("a pi that cannot be found is not installed, and says how to point the bridge at it", async () => {
		t = await LiveRig.create();
		const parts = createPiParts(
			{ catalog: { emit: () => {} } },
			{
				install: {
					cli: { found: false, reason: "pi was not found on PATH; set pi.cliPath in the bridge's config" },
					env: t.world.env.env(),
					agentDir: t.world.env.agentDir,
				},
				hostDir: join(t.world.env.root, "missing-host"),
				holders: { root: t.world.holdersRoot, command: HOLDER_COMMAND },
			},
		);
		const backend = piBackendOf(parts);
		try {
			expect(await backend.status()).toMatchObject({
				installed: false,
				usable: false,
				issues: [{ severity: "error", message: expect.stringContaining("pi.cliPath") }],
			});
		} finally {
			await backend.dispose();
		}
	});
});

describe("the probe a catalog is read with", () => {
	/** The catalog of the world's project, read with a user's extension whose `session_start` does `body`. */
	async function probedWith(rig: LiveRig, body: string) {
		const folder = join(rig.world.env.agentDir, "extensions");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "starts.ts"), `export default function (pi) {\n${body}\n}\n`);
		const { env, agentDir } = rig.world.env;
		return probeCatalog(
			{ cli: { found: true, path: PI_BIN }, env: env(), agentDir },
			rig.cwd,
			new AbortController().signal,
		);
	}

	test("fails at once, naming it, when an extension asks a human while Pi starts", async () => {
		t = await LiveRig.create();
		const began = performance.now();
		const read = await probedWith(
			t,
			`pi.on("session_start", async (_event, ctx) => { await ctx.ui.select("Trust this folder?", ["yes", "no"]); });`,
		);
		expect(read).toEqual({ failure: expect.stringContaining('"Trust this folder?"') });
		expect(performance.now() - began).toBeLessThan(10_000);
	});

	test("reads on past a status line and a notice, which ask nothing", async () => {
		t = await LiveRig.create();
		const read = await probedWith(
			t,
			`pi.on("session_start", (_event, ctx) => { ctx.ui.setStatus("k", "busy"); ctx.ui.notify("hello", "info"); });`,
		);
		expect(read).not.toHaveProperty("failure");
		expect(read).toMatchObject({ thinking: expect.any(String) });
	});
});
