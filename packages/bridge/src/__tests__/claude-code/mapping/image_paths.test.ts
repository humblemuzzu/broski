/**
 * Adapter README D11: a prompt that names image files by path shows them as the same attachments live, in history and
 * in the terminal tail: an absolute path as it is, `./` and `../` from the session's folder, `~/` from the `HOME` the CLI
 * runs with (never the bridge's own home).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import type { PathBase } from "../../../backends/claude-code/ports/mapping";
import { itemsOf } from "../../../backends/claude-code/store/items";
import { LineTranslator } from "../../../backends/claude-code/terminal/translate";
import type { AttachmentRef } from "../../../contract";
import { prompt } from "../terminal/lines";
import { userText } from "./frames";
import { NOW, newMapper, ofType, play } from "./helpers";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function folders(): { paths: PathBase; project: string; home: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "broski-image-paths-")));
	roots.push(root);
	const project = join(root, "project");
	const home = join(root, "home");
	for (const dir of [join(project, "shots"), home]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(project, "shots", "button.png"), "png");
	writeFileSync(join(home, "desk.jpg"), "jpg");
	return { paths: { cwd: project, home }, project, home };
}

const TEXT = "the button in ./shots/button.png looks off, compare ~/desk.jpg";

function live(paths: PathBase): readonly AttachmentRef[] | undefined {
	const events = play(
		[userText(TEXT)],
		newMapper(() => NOW, paths),
	).streams.get("");
	return ofType(events, "user_message")[0]?.attachments;
}

function history(paths: PathBase): readonly AttachmentRef[] | undefined {
	const message: SessionMessage = {
		type: "user",
		uuid: crypto.randomUUID(),
		session_id: crypto.randomUUID(),
		message: { role: "user", content: TEXT },
		parent_tool_use_id: null,
		parent_agent_id: null,
	};
	const context = {
		sessionId: message.session_id,
		prompt: () => undefined,
		blockBase: 0,
		toolName: () => undefined,
		childOf: () => undefined,
		paths,
	};
	const item = itemsOf(message, context).find((entry) => entry.kind === "user_message");
	return item?.kind === "user_message" ? item.attachments : undefined;
}

function tail(paths: PathBase): readonly AttachmentRef[] | undefined {
	const events = new LineTranslator(paths.home).translate(prompt(TEXT, crypto.randomUUID(), { cwd: paths.cwd }));
	const said = events.find((mapped) => mapped.event.type === "user_message")?.event;
	return said?.type === "user_message" ? said.attachments : undefined;
}

describe("image files a prompt names by path", () => {
	test("are the same attachments live, in history and in the tail, from the session's folder and the CLI's HOME", () => {
		const { paths, project, home } = folders();
		const expected: AttachmentRef[] = [
			{ kind: "file", uri: join(project, "shots", "button.png"), mimeType: "image/png", name: "button.png" },
			{ kind: "file", uri: join(home, "desk.jpg"), mimeType: "image/jpeg", name: "desk.jpg" },
		];
		expect(live(paths)).toEqual(expected);
		expect(history(paths)).toEqual(expected);
		expect(tail(paths)).toEqual(expected);
	});

	test("with no folder or HOME known, a relative or ~/ path is no attachment", () => {
		const unknown = { cwd: undefined, home: undefined };
		expect(live(unknown)).toEqual([]);
		expect(history(unknown)).toEqual([]);
		expect(tail(unknown)).toEqual([]);
	});
});
