/**
 * agy 1.5.25 lists a conversation whose summary it never filled in with the lister's own folder and Go's zero time
 * (run: 2026-12-06, a terminal conversation kept in a `.pb` beside its `.db`), and a conversation open in a terminal by
 * its last summary, which lags its own writes. The production backend, over files laid out as agy lays them out in its
 * app data folder, dates each row by the later of agy's time and the conversation's last write, files a row agy kept no
 * folder for under the folder agy's prompt history names, and opens it there.
 */

import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agyDisk } from "../../backends/antigravity/store/disk";
import type { SessionSummary, SessionsListResult } from "../../contract";
import { AnsweringAgy } from "./answering-agy";
import { INIT_1_5_27, makeBackend, SINK, tempRoot } from "./backend-rig";

const STUB = "0d9f3a52-6c1e-4b7a-9e20-3f5b8c1d2a47";
const LAGGING = "7a1c4e90-2b3d-4f6a-8c5e-1d2f3a4b5c6d";
const SETTLED = "b2e4f6a8-1c3d-4e5f-9a7b-6c8d0e2f4a1b";
const BARE = "c3d5e7f9-2a4b-4c6d-8e0f-1a3b5c7d9e2f";
const GO_ZERO_TIME = "0001-01-01T00:00:00Z";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 6, 2, minute));

/** agy's app data folder: each conversation's files written at the times given, and the prompt history's lines. */
function agyFolder(appDataDir: string, files: Record<string, Date>, history: readonly string[]) {
	const conversations = join(appDataDir, "conversations");
	mkdirSync(conversations, { recursive: true });
	for (const [name, written] of Object.entries(files)) {
		const path = join(conversations, name);
		writeFileSync(path, "");
		utimesSync(path, written, written);
	}
	writeFileSync(join(appDataDir, "history.jsonl"), history.map((line) => `${line}\n`).join(""));
}

function typed(conversationId: string, workspace: string, minute: number): string {
	return JSON.stringify({ display: "go on", timestamp: at(minute).getTime(), workspace, conversationId });
}

function items(listed: SessionsListResult): SessionSummary[] {
	if (listed.status !== "accepted") throw new Error(listed.rejection.message);
	return listed.page.items;
}

describe("a row agy lists with less than its conversation's files and prompts say", () => {
	test("is dated by its last write and filed under the folder its last prompt was typed in", async () => {
		const paths = tempRoot();
		const other = join(paths.root, "other");
		mkdirSync(other);
		agyFolder(
			paths.appDataDir,
			{
				[`${STUB}.db`]: at(14),
				[`${STUB}.pb`]: at(25),
				[`${LAGGING}.db`]: at(37),
				[`${SETTLED}.db`]: at(1),
			},
			[
				typed(STUB, other, 10),
				"not a line of agy's",
				JSON.stringify({ display: "no conversation", timestamp: 1, workspace: other }),
				typed(LAGGING, other, 30),
				typed(STUB, paths.cwd, 20),
			],
		);
		const sessions = [
			{ sessionId: STUB, cwd: paths.voidDir, title: "Plan the importer", updatedAt: GO_ZERO_TIME },
			{ sessionId: LAGGING, cwd: paths.cwd, title: "Release review", updatedAt: "2026-12-06T02:05:50Z" },
			{ sessionId: SETTLED, cwd: paths.cwd, title: "Casual greeting", updatedAt: "2026-12-06T02:03:00Z" },
			{ sessionId: BARE, cwd: paths.voidDir, title: "Ask a sub-agent", updatedAt: GO_ZERO_TIME },
		];
		const agy = new AnsweringAgy({}, { initialize: [INIT_1_5_27], "session/list": [{ result: { sessions } }] });
		const backend = makeBackend(paths, agy.launch);
		try {
			const all = items(await backend.listSessions({}, { limit: 10 }));
			expect(all.map((row) => [row.session.sessionId, row.cwd, row.updatedAt])).toEqual([
				[LAGGING, paths.cwd, at(37).getTime()],
				[STUB, paths.cwd, at(25).getTime()],
				[SETTLED, paths.cwd, Date.parse("2026-12-06T02:03:00Z")],
				[BARE, undefined, 0],
			]);
			const project = items(await backend.listSessions({ cwd: paths.cwd }, { limit: 10 }));
			expect(project.map((row) => row.session.sessionId)).toEqual([LAGGING, STUB, SETTLED]);
			expect(items(await backend.listSessions({ cwd: other }, { limit: 10 }))).toEqual([]);
			expect(agy.sent(false)).toEqual(["session/list"]);
		} finally {
			await backend.dispose();
		}
	});

	test("with no folder of agy's opens in the folder its prompts were typed in", async () => {
		const paths = tempRoot();
		agyFolder(paths.appDataDir, { [`${STUB}.pb`]: at(25) }, [typed(STUB, paths.cwd, 20)]);
		const agy = new AnsweringAgy(
			{ initialize: [INIT_1_5_27], "session/load": [{ result: { configOptions: [] } }] },
			{
				initialize: [INIT_1_5_27],
				"session/list": [{ result: { sessions: [{ sessionId: STUB, cwd: paths.voidDir, updatedAt: GO_ZERO_TIME }] } }],
			},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const opened = await backend.open(
				{ kind: "existing", session: { backend: "antigravity", sessionId: STUB } },
				SINK,
			);
			expect(opened.status).toBe("accepted");
			expect(agy.written.find((record) => record.method === "session/load")?.params).toMatchObject({
				sessionId: STUB,
				cwd: paths.cwd,
			});
		} finally {
			await backend.dispose();
		}
	});
});

describe("agy's files as the bridge reads them", () => {
	test("a prompt typed since the last read moves the conversation; an id that is not agy's names no file", () => {
		const { root, appDataDir, cwd } = tempRoot();
		const later = join(root, "later");
		mkdirSync(later);
		agyFolder(appDataDir, { [`${STUB}.db`]: at(14) }, [typed(STUB, cwd, 20)]);
		const disk = agyDisk(appDataDir);
		expect(disk.typedIn(STUB)).toBe(cwd);
		appendFileSync(join(appDataDir, "history.jsonl"), `${typed(STUB, later, 40)}\n`);
		expect(disk.typedIn(STUB)).toBe(later);
		expect(disk.writtenAt(STUB)).toBe(at(14).getTime());
		writeFileSync(join(appDataDir, `${STUB}.db`), "");
		expect(disk.writtenAt(`../${STUB}`)).toBeUndefined();
		expect(disk.writtenAt(BARE)).toBeUndefined();
		expect(agyDisk(join(root, "no-agy")).typedIn(STUB)).toBeUndefined();
	});
});
