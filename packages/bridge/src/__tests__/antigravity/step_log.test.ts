/**
 * agy 1.5.25 replays nothing of a conversation it keeps in a `.pb` (run: 2026-12-06: `session/load` answered with no
 * `session/update`, where another conversation open in a terminal replayed 758). Its own step log of the conversation
 * (`brain/<id>/.system_generated/logs/transcript_full.jsonl`) stands in, for a stored read and for a host alike. The
 * log's lines here have the shape of agy's: the person's words wrapped in `<USER_REQUEST>`, an answer's thinking, text
 * and calls, and a result per call with agy's `Created At:` lines ahead of it.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stepItems } from "../../backends/antigravity/store/step-log";
import type { SessionRef, TranscriptItem, TranscriptReadResult } from "../../contract";
import { TranscriptItem as TranscriptItemSchema } from "../../contract";
import { AnsweringAgy } from "./answering-agy";
import { INIT_1_5_24, makeBackend, SINK, tempRoot } from "./backend-rig";

const SESSION = "0d9f3a52-6c1e-4b7a-9e20-3f5b8c1d2a47";
const REF: SessionRef = { backend: "antigravity", sessionId: SESSION };
const at = (second: number) => `2026-12-06T01:44:${String(second).padStart(2, "0")}Z`;
const TIMES = "Created At: 2026-12-06T07:14:56+05:30\nCompleted At: 2026-12-06T07:14:57+05:30\n";

const LOG = [
	{
		step_index: 0,
		source: "USER_EXPLICIT",
		type: "USER_INPUT",
		status: "DONE",
		created_at: at(0),
		content:
			"<USER_REQUEST>\nPlan the importer\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-06T07:14:53+05:30.\n</ADDITIONAL_METADATA>",
	},
	{
		step_index: 1,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		created_at: at(1),
		model: "gemini-test",
		content: "Reading the code first.",
		thinking: "Look at the layout.",
		tool_calls: [
			{ name: "run_command", args: { CommandLine: "git status", Cwd: "/Users/me/project" } },
			{ name: "edit_file", args: { Path: "/Users/me/project/src/a.ts" } },
		],
	},
	{
		step_index: 2,
		source: "MODEL",
		type: "GENERIC",
		status: "DONE",
		created_at: at(2),
		content: `${TIMES}Command exited with code 0.\n\nCommand output:\nclean`,
	},
	{
		step_index: 3,
		source: "MODEL",
		type: "GENERIC",
		status: "ERROR",
		created_at: at(3),
		content: `${TIMES}Encountered error in step execution: target content not found`,
		error: "target content not found",
	},
	{ step_index: 4, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: at(4), content: "agy's own" },
	{
		step_index: 5,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		created_at: at(5),
		content: "Starting the dev server.",
		tool_calls: [{ name: "run_command", args: { CommandLine: "bun dev" } }],
	},
	{
		step_index: 6,
		source: "MODEL",
		type: "GENERIC",
		status: "RUNNING",
		created_at: at(6),
		content: "Created At: 2026-12-06T07:15:00+05:30\nTool is running as a background task",
	},
];

const logText = (extra: readonly string[] = []) =>
	[...LOG.map((step) => JSON.stringify(step)), ...extra].map((line) => `${line}\n`).join("");

/** Each item as its kind and what a person reads of it. */
function shown(items: readonly TranscriptItem[]): string[] {
	return items.map((item) => {
		switch (item.kind) {
			case "user_message":
				return `user: ${item.text}`;
			case "block":
				return `${item.block}: ${item.text}`;
			case "tool_call":
				return `call ${item.toolCallId} ${item.name}: ${item.title}`;
			case "tool_result":
				return `result ${item.toolCallId} ${item.outcome}: ${item.result.error ?? item.result.content.map((c) => (c.kind === "text" ? c.text : "")).join("")}`;
			default:
				return `${item.kind}: ${"text" in item ? item.text : ""}`;
		}
	});
}

const EXPECTED = [
	"user: Plan the importer",
	"thinking: Look at the layout.",
	"text: Reading the code first.",
	"call step-1-0 run_command: git status",
	"call step-1-1 edit_file: a.ts",
	"result step-1-0 completed: Command exited with code 0.\n\nCommand output:\nclean",
	"result step-1-1 failed: target content not found",
	"text: Starting the dev server.",
	"call step-5-0 run_command: bun dev",
];

function writeLog(appDataDir: string, text: string): void {
	const dir = join(appDataDir, "brain", SESSION, ".system_generated", "logs");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "transcript_full.jsonl"), text);
}

function newestFirst(read: TranscriptReadResult): TranscriptItem[] {
	if (read.status !== "accepted") throw new Error(read.rejection.message);
	return read.page.items;
}

describe("agy's step log", () => {
	test("is the person's words, each answer's thinking, text and calls, and each call's end, at its step's time", () => {
		const items = stepItems(SESSION, logText(["not a line of agy's"]), 7);
		expect(shown(items)).toEqual([...EXPECTED, "notice: 1 step of agy's log was not readable."]);
		expect(items.every((item) => TranscriptItemSchema.safeParse(item).success)).toBe(true);
		expect(items.map((item) => item.id)).toEqual(items.map((_, index) => `${SESSION}:${index}`));
		expect(items[0]?.at).toBe(Date.parse(at(0)));
		expect(items.at(-1)?.at).toBe(7);
	});

	test("stands in for a stored read whose replay held nothing", async () => {
		const paths = tempRoot();
		writeLog(paths.appDataDir, logText());
		const listed = { sessions: [{ sessionId: SESSION, cwd: paths.cwd, updatedAt: "2026-12-06T01:55:00Z" }] };
		const agy = new AnsweringAgy(
			{},
			{
				initialize: [INIT_1_5_24],
				"session/list": [{ result: listed }],
				"session/load": [{ result: {} }],
				"session/close": [{ result: {} }],
			},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const items = newestFirst(await backend.readTranscript(REF, { limit: 50 }));
			expect(shown(items.toReversed())).toEqual(EXPECTED);
			expect(agy.sent(false)).toEqual(["session/list", "session/load", "session/close"]);
		} finally {
			await backend.dispose();
		}
	});

	test("is a host's history when the front's load replayed nothing", async () => {
		const paths = tempRoot();
		writeLog(paths.appDataDir, logText());
		const agy = new AnsweringAgy(
			{ initialize: [INIT_1_5_24], "session/load": [{ result: { configOptions: [] } }] },
			{
				initialize: [INIT_1_5_24],
				"session/list": [{ result: { sessions: [{ sessionId: SESSION, cwd: paths.cwd, updatedAt: at(9) }] } }],
			},
		);
		const backend = makeBackend(paths, agy.launch);
		try {
			const opened = await backend.open({ kind: "existing", session: REF }, SINK);
			expect(opened.status).toBe("accepted");
			const items = newestFirst(await backend.readTranscript(REF, { limit: 50 }));
			expect(shown(items.toReversed())).toEqual(EXPECTED);
			expect(agy.sent(false)).not.toContain("session/load");
		} finally {
			await backend.dispose();
		}
	});
});
