/**
 * A last line is parsed to tell whether a crash tore it (store/torn-tail.ts); what it was found to be is remembered, so
 * a rebuild of the index reads no unchanged last line again, and a file that changed is read again where it did.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, renameSync, truncateSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { indexSessionFile, lastEntryId } from "../../backends/pi/store/jsonl-reader";
import { readText } from "../../backends/pi/store/line-scanner";
import { TornTails } from "../../backends/pi/store/torn-tail";
import { createPiTestEnv, type PiTestEnv } from "./helpers/pi-test-env";
import { iso, SessionBuilder, textBlock, writeSession } from "./store_fixtures";

let env: PiTestEnv;

beforeEach(() => {
	env = createPiTestEnv();
});

afterEach(() => {
	env.dispose();
});

const HUGE_CHARS = 4 * 1024 * 1024;

function message(id: string, parentId: string, content: string, at: number): string {
	return JSON.stringify({ type: "message", id, parentId, timestamp: iso(at), message: { role: "user", content } });
}

/** A session whose last line is a user message of 4 Mi escaped quotes; its id and line length, and the reply under it. */
function hugeSession(): { path: string; huge: string; hugeLength: number; reply: string } {
	const builder = new SessionBuilder({ id: "huge", cwd: env.cwd, version: 3, createdAt: 1_000 });
	builder.user("hello", 2_000);
	const reply = builder.assistant([textBlock("hi")], 3_000);
	const path = writeSession(env.sessionDir, builder);
	const line = message("huge0001", reply, '"'.repeat(HUGE_CHARS), 4_000);
	appendFileSync(path, `${line}\n`);
	return { path, huge: "huge0001", hugeLength: Buffer.byteLength(line), reply };
}

/** Tails whose reads of whole lines are counted by length. */
function countedTails(): { tails: TornTails; reads: number[] } {
	const reads: number[] = [];
	const tails = new TornTails((handle: FileHandle, offset: number, length: number) => {
		reads.push(length);
		return readText(handle, offset, length);
	});
	return { tails, reads };
}

async function leafOf(path: string, tails: TornTails): Promise<string | null> {
	const index = await indexSessionFile(path, tails);
	if (index === undefined || index === "too_large") throw new Error("the file was not indexed");
	return lastEntryId(index);
}

test("a rebuild with the huge last line unchanged does not read it again", async () => {
	const { path, huge, hugeLength } = hugeSession();
	const { tails, reads } = countedTails();

	expect(await leafOf(path, tails)).toBe(huge);
	expect(reads).toEqual([hugeLength]);
	expect(await leafOf(path, tails)).toBe(huge);
	expect(await leafOf(path, tails)).toBe(huge);
	expect(reads).toEqual([hugeLength]);
});

test("an appended file has its new last line checked, and the huge one under it is not read again", async () => {
	const { path, huge, hugeLength } = hugeSession();
	const { tails, reads } = countedTails();
	await leafOf(path, tails);

	const torn = message("torn0001", huge, "never finished", 5_000).slice(0, -12);
	appendFileSync(path, `${torn}\n`);
	expect(await leafOf(path, tails)).toBe(huge);
	expect(reads).toEqual([hugeLength, torn.length]);

	const after = message("after001", huge, "written after", 6_000);
	appendFileSync(path, `${after}\n`);
	expect(await leafOf(path, tails)).toBe("after001");
	expect(reads).toEqual([hugeLength, torn.length, after.length]);
});

test("a file put in its place, or cut shorter, has its huge last line read again", async () => {
	const { path, huge, hugeLength } = hugeSession();
	const { tails, reads } = countedTails();
	await leafOf(path, tails);

	const replacement = `${path}.new`;
	writeFileSync(replacement, readFileSync(path));
	renameSync(replacement, path);
	expect(await leafOf(path, tails)).toBe(huge);
	expect(reads).toEqual([hugeLength, hugeLength]);

	const whole = readFileSync(path).length;
	const after = message("after001", huge, "written after", 6_000);
	appendFileSync(path, `${after}\n`);
	await leafOf(path, tails);
	truncateSync(path, whole);
	expect(await leafOf(path, tails)).toBe(huge);
	expect(reads).toEqual([hugeLength, hugeLength, after.length, hugeLength]);
});

test("a last line rewritten in place under the same length is read again, and the line under it then checked", async () => {
	const { path, hugeLength, reply } = hugeSession();
	const { tails, reads } = countedTails();
	await leafOf(path, tails);

	const bytes = readFileSync(path);
	bytes.write("xxxxxxxxxxxx", bytes.length - 13, "latin1");
	writeFileSync(path, bytes);
	expect(await leafOf(path, tails)).toBe(reply);
	expect(reads.slice(0, 2)).toEqual([hugeLength, hugeLength]);
	expect(reads).toHaveLength(3);
});
