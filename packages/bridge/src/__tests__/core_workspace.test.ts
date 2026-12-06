/**
 * The core's rules for workspace requests, with the real workspace host behind it: one answer each, the bounds
 * checked before the schema, and answers read again smaller to fit the link instead of being cut.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClientMessage, MAX_LIST_ITEMS, MAX_MESSAGE_BYTES } from "../contract";
import { type CoreRig, isProtocolError, startCoreRig } from "./helpers/core-rig";
import { accepted, rejectionCode, startWorkspaceRig, tempDirectory } from "./helpers/workspace-rig";

const home = tempDirectory("broski-core-workspace-");
const savedHome = process.env.HOME;
const rigs: CoreRig[] = [];

beforeAll(() => {
	process.env.HOME = home;
});

afterAll(async () => {
	for (const rig of rigs) await rig.core.dispose();
	process.env.HOME = savedHome;
	rmSync(home, { recursive: true, force: true });
});

async function workspaceRig(maxFrameBytes?: number): Promise<CoreRig> {
	const rig = await startWorkspaceRig(maxFrameBytes === undefined ? {} : { maxFrameBytes });
	rigs.push(rig);
	return rig;
}

const UNSERVED: ReadonlyArray<[ClientMessage["type"], object]> = [
	["workspace.info", {}],
	["fs.list", { path: "/tmp" }],
	["fs.read", { path: "/tmp/x" }],
	["fs.search", { root: "/tmp", query: "x" }],
	["git.status", { cwd: "/tmp" }],
	["git.diff", { cwd: "/tmp" }],
	["git.stage", { cwd: "/tmp", paths: ["."] }],
	["git.unstage", { cwd: "/tmp", paths: ["."] }],
	["git.commit", { cwd: "/tmp", message: "m" }],
	["git.branches", { cwd: "/tmp" }],
	["git.checkout", { cwd: "/tmp", branch: "main" }],
	["git.log", { cwd: "/tmp" }],
];

describe("a bridge without a workspace", () => {
	test("answers every workspace request unsupported, once", async () => {
		const rig = await startCoreRig();
		const phone = await rig.client("phone");
		for (const [type, body] of UNSERVED) {
			const before = phone.messages.length;
			await phone.sendFrame({ type: "contract", message: { type, requestId: type, ...body } });
			const answers = phone.messages.slice(before);
			expect(answers).toHaveLength(1);
			const [answer] = answers;
			expect(answer && "result" in answer ? rejectionCode(answer.result) : answer?.type).toBe("unsupported");
		}
	});
});

describe("the bounds of a workspace request", () => {
	test("a request over a list or the message bound is refused before the schema", async () => {
		const rig = await workspaceRig();
		const phone = await rig.client("phone");
		const paths = Array.from({ length: MAX_LIST_ITEMS + 1 }, (_, index) => `f${index}`);
		const stage = await phone.request("git.stage", { cwd: home, paths });
		expect(isProtocolError(stage) && stage.error.message).toBe(
			`a list holds ${MAX_LIST_ITEMS + 1} entries; at most ${MAX_LIST_ITEMS}`,
		);
		const commit = await phone.request("git.commit", { cwd: home, message: "m".repeat(MAX_MESSAGE_BYTES) });
		expect(isProtocolError(commit) && commit.error.message).toStartWith("the frame is");
	});
});

describe("an answer larger than the link carries", () => {
	test("is read again smaller and says so, with the file's content whole and every frame within the link", async () => {
		const cap = 128 * 1024;
		const rig = await workspaceRig(cap);
		const phone = await rig.client("phone");
		const root = join(home, "large");
		mkdirSync(root);
		const text = "0123456789abcdef\n".repeat(64 * 1024);
		writeFileSync(join(root, "big.txt"), text);
		const read = accepted((await phone.ok("fs.read", { path: join(root, "big.txt") })).result);
		expect(read.truncated).toBe(true);
		expect(read.length).toBeLessThan(cap);
		expect(read.content).toBe(text.slice(0, read.length));
		expect(Math.max(...phone.frameSizes)).toBeLessThanOrEqual(cap);
	});

	test("is a shorter page when it is a page, whose cursor goes on where it ended", async () => {
		const cap = 16 * 1024;
		const rig = await workspaceRig(cap);
		const phone = await rig.client("phone");
		const root = join(home, "long-names");
		mkdirSync(root);
		const names = Array.from({ length: 300 }, (_, index) => `${String(index).padStart(3, "0")}${"n".repeat(200)}`);
		for (const name of names) writeFileSync(join(root, name), "");
		const listed: string[] = [];
		let cursor: string | undefined;
		do {
			const page = accepted((await phone.ok("fs.list", { path: root, limit: 200, ...(cursor && { cursor }) })).result);
			expect(page.entries.length).toBeLessThan(200);
			listed.push(...page.entries.map((entry) => entry.name));
			cursor = page.nextCursor;
		} while (cursor);
		expect(listed).toEqual(names);
		expect(Math.max(...phone.frameSizes)).toBeLessThanOrEqual(cap);
	});
});
