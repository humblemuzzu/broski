/**
 * What the catalogue reads of the user's and managed settings (adapter README D5, D7, D13): the status's hook and
 * broski_notify issues, the cached sideload fact a launch takes, and the permissions axis.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { ResolvedSettings, Settings } from "@anthropic-ai/claude-agent-sdk";
import type { FakeQuery } from "../helpers/fake-query";
import { catalogueRig, initAnswer, probeQuery, type Rig, type RigOptions } from "./rig";

const rigs: Rig[] = [];
afterEach(() => {
	for (const rig of rigs.splice(0)) rig.dispose();
});

function rigOf(options: RigOptions = {}): Rig {
	const rig = catalogueRig(options);
	rigs.push(rig);
	return rig;
}

function scripted(count: number): FakeQuery[] {
	return Array.from({ length: count }, () => probeQuery(initAnswer()));
}

function settingsFrom(source: ResolvedSettings["sources"][number]["source"], settings: Settings) {
	return async (): Promise<ResolvedSettings> => ({
		effective: settings,
		provenance: Object.fromEntries(Object.keys(settings).map((key) => [key, { source }])),
		sources: [{ source, settings }],
	});
}

const NOTIFY = () => ({
	server: { name: "broski", url: "https://127.0.0.1:1/mcp", token: "t" },
	rebind: () => {},
	release: () => {},
});

describe("the status", () => {
	const url = "https://127.0.0.1:18274/cc-terminal-hook";
	const blocking = async () => ({
		effective: {
			hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "http" as const, url }] }] },
			allowedHttpHookUrls: ["https://hooks.example.com/*"],
		},
		provenance: {},
		sources: [{ source: "managed" as const, settings: { allowedHttpHookUrls: ["https://hooks.example.com/*"] } }],
	});

	test("warns when a managed URL list leaves our terminal hook out, only while terminal asks are on", async () => {
		const on = rigOf({
			queries: scripted(1),
			terminal: { hookAsks: () => undefined },
			sdk: { resolveSettings: blocking },
		});
		const warned = await on.catalogue.status();
		expect(warned.issues.map((issue) => issue.severity)).toEqual(["warning"]);
		expect(warned.issues[0]?.message).toContain("managed settings");
		expect(warned.usable).toBe(true);
		const off = rigOf({ queries: scripted(1), sdk: { resolveSettings: blocking } });
		expect((await off.catalogue.status()).issues).toEqual([]);
	});

	test("says broski_notify is off while managed settings block sideloading; other sources' flag does not count", async () => {
		const managed = rigOf({
			queries: scripted(1),
			mcpServer: NOTIFY,
			sdk: { resolveSettings: settingsFrom("managed", { disableSideloadFlags: true }) },
		});
		expect(await managed.catalogue.sideloadBlocked()).toBe(true);
		const warned = await managed.catalogue.status();
		expect(warned.usable).toBe(true);
		expect(warned.issues.map((issue) => issue.message)).toEqual([expect.stringContaining("disableSideloadFlags")]);
		const user = rigOf({
			queries: scripted(1),
			mcpServer: NOTIFY,
			sdk: { resolveSettings: settingsFrom("user", { disableSideloadFlags: true }) },
		});
		expect(await user.catalogue.sideloadBlocked()).toBe(false);
		expect((await user.catalogue.status()).issues).toEqual([]);
		const noNotify = rigOf({
			queries: scripted(1),
			sdk: { resolveSettings: settingsFrom("managed", { disableSideloadFlags: true }) },
		});
		expect((await noNotify.catalogue.status()).issues).toEqual([]);
	});

	test("reads the settings once for launches until an invalidation, and afresh for every status", async () => {
		let reads = 0;
		const read = settingsFrom("managed", { disableSideloadFlags: true });
		const rig = rigOf({
			queries: scripted(1),
			mcpServer: NOTIFY,
			sdk: {
				resolveSettings: () => {
					reads += 1;
					return read();
				},
			},
		});
		await rig.catalogue.sideloadBlocked();
		await rig.catalogue.sideloadBlocked();
		expect(reads).toBe(1);
		rig.catalogue.invalidate();
		await rig.catalogue.sideloadBlocked();
		expect(reads).toBe(2);
		await rig.catalogue.status();
		expect(reads).toBe(3);
	});

	test("a launch refused for broski_notify is remembered until an invalidation, though no settings read shows why", async () => {
		let reads = 0;
		const rig = rigOf({
			queries: scripted(1),
			mcpServer: NOTIFY,
			sdk: {
				resolveSettings: () => {
					reads += 1;
					return settingsFrom("user", {})();
				},
			},
		});
		expect(await rig.catalogue.sideloadBlocked()).toBe(false);
		rig.catalogue.sideloadRefused();
		expect(await rig.catalogue.sideloadBlocked()).toBe(true);
		expect(await rig.catalogue.sideloadBlocked()).toBe(true);
		expect(reads).toBe(1);
		const issues = (await rig.catalogue.status()).issues.map((issue) => issue.message);
		expect(issues).toEqual([expect.stringContaining("disableSideloadFlags")]);
		rig.catalogue.invalidate();
		expect(await rig.catalogue.sideloadBlocked()).toBe(false);
	});

	test("warns while the last launch that carried broski_notify did not have it applied", async () => {
		const rig = rigOf({ queries: scripted(1), mcpServer: NOTIFY });
		const issuesOf = async () => (await rig.catalogue.status()).issues.map((issue) => issue.message);
		rig.catalogue.observe("/p", initAnswer({ mcp_servers_applied: false }), true);
		expect(await issuesOf()).toEqual([expect.stringContaining("did not take Broski's MCP server")]);
		rig.catalogue.observe("/p", initAnswer(), false);
		expect(await issuesOf()).toHaveLength(1);
		rig.catalogue.observe("/p", initAnswer({ mcp_servers_applied: true }), true);
		expect(await issuesOf()).toEqual([]);
		rig.catalogue.observe("/p", initAnswer(), true);
		expect(await issuesOf()).toHaveLength(1);
	});
});

describe("the modes", () => {
	test("a bridge running as root outside a sandbox does not offer bypass", async () => {
		const valuesOf = async (uid: number) => {
			const listed = await rigOf({ queries: scripted(1), uid }).catalogue.modes("/project");
			return listed.status === "accepted" ? listed.modes[0]?.options.map((option) => option.value) : [];
		};
		expect(await valuesOf(0)).not.toContain("bypassPermissions");
		expect(await valuesOf(501)).toContain("bypassPermissions");
	});

	test("inherits permissions.defaultMode from user settings and filters escalating project-tier defaults", async () => {
		const userAccept = rigOf({
			queries: scripted(1),
			sdk: {
				resolveSettings: async () => ({
					effective: { permissions: { defaultMode: "acceptEdits" as const } },
					provenance: {},
					sources: [{ source: "user" as const, settings: { permissions: { defaultMode: "acceptEdits" as const } } }],
				}),
			},
		});
		const inherited = await userAccept.catalogue.modes("/project");
		expect(inherited.status === "accepted" && inherited.modes[0]?.defaultValue).toBe("acceptEdits");

		const repoEscalation = rigOf({
			queries: scripted(1),
			sdk: {
				resolveSettings: async () => ({
					effective: { permissions: { defaultMode: "bypassPermissions" as const } },
					provenance: {},
					sources: [
						{ source: "project" as const, settings: { permissions: { defaultMode: "bypassPermissions" as const } } },
					],
				}),
			},
		});
		const filtered = await repoEscalation.catalogue.modes("/project");
		expect(filtered.status === "accepted" && filtered.modes[0]?.defaultValue).toBe("default");
	});

	test("leaves out the modes the settings disable, and a disabled default falls back to default", async () => {
		const axisOf = async (settings: Settings) => {
			const rig = rigOf({ queries: scripted(1), sdk: { resolveSettings: settingsFrom("user", settings) } });
			const listed = await rig.catalogue.modes("/project");
			if (listed.status !== "accepted") throw new Error("modes were rejected");
			return listed.modes[0];
		};
		const noAuto = await axisOf({ permissions: { disableAutoMode: "disable", defaultMode: "auto" } });
		expect(noAuto?.options.map((option) => option.value)).not.toContain("auto");
		expect(noAuto?.defaultValue).toBe("default");
		const topLevel = await axisOf({ disableAutoMode: "disable" });
		expect(topLevel?.options.map((option) => option.value)).not.toContain("auto");
		const noBypass = await axisOf({ permissions: { disableBypassPermissionsMode: "disable" } });
		expect(noBypass?.options.map((option) => option.value)).toEqual([
			"default",
			"acceptEdits",
			"plan",
			"auto",
			"dontAsk",
		]);
	});
});
