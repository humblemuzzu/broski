/**
 * Where the store writes a fork of a session whose cwd is a symlink. Pi keeps a session in the directory it derives from
 * the cwd its header names, resolved but not followed through symlinks (pi-coding-agent 1.10.0
 * `dist/core/session-manager.js:293-298, 665`), while a terminal lists the sessions of `process.cwd()`, the physical
 * path (`dist/main.js:98, 370`), and the bridge files the sessions it makes under that real path. A fork stays beside
 * its source when the source lies in either directory, so a terminal that listed the source lists the fork.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CatalogFeed } from "../../backends/pi/catalog-feed";
import { listSessions, NO_LIVE } from "../../backends/pi/store/list";
import { forkStored, type MutationDeps, removeStored, renameStored } from "../../backends/pi/store/mutations";
import { piSessionDirs, type SessionDirs } from "../../backends/pi/store/session-dir";
import { SessionIndex } from "../../backends/pi/store/session-index";
import { ToolChildren } from "../../backends/pi/store/tool-children";
import { createPiTestEnv, type PiTestEnv } from "./helpers/pi-test-env";
import { itemsOfEntryStub, SessionBuilder, T0, textBlock, writeSession } from "./store_fixtures";

let env: PiTestEnv;
let link: string;
let dirs: SessionDirs;
let deps: MutationDeps;

beforeEach(() => {
	env = createPiTestEnv();
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
	link = join(env.root, "link-to-project");
	symlinkSync(env.cwd, link);
	dirs = piSessionDirs(env.agentDir);
	deps = {
		index: new SessionIndex(dirs),
		dirs,
		catalog: new CatalogFeed({ emit: () => {} }),
		now: () => T0,
		itemsOf: itemsOfEntryStub,
	};
});

afterEach(() => {
	env.dispose();
});

function linkedSession(id: string): SessionBuilder {
	const builder = new SessionBuilder({ id, cwd: link, version: 3 });
	builder.user("question", 100);
	builder.assistant([textBlock("answer")], 200);
	return builder;
}

async function fork(sessionId: string): Promise<{ readonly id: string; readonly path: string }> {
	const forked = await forkStored(deps, sessionId, undefined, NO_LIVE);
	if (forked.status === "rejected") throw new Error(forked.rejection.message);
	const found = await deps.index.find(forked.session.sessionId);
	if (found === undefined) throw new Error("the fork cannot be found");
	return { id: forked.session.sessionId, path: found.path };
}

/** What `pi -r` lists in the folder: the sessions of its physical path, as the terminal's `process.cwd()` gives it. */
async function terminalLists(): Promise<string[]> {
	return (await SessionManager.list(realpathSync(link))).map((info) => info.id);
}

/** What `/resume` lists in a terminal session begun in the folder: the sessions of that session's own cwd. */
async function inSessionLists(): Promise<string[]> {
	const manager = SessionManager.create(realpathSync(link));
	return (await SessionManager.list(manager.getCwd(), manager.getCustomSessionDir())).map((info) => info.id);
}

async function bridgeLists(): Promise<string[]> {
	const listed = await listSessions(deps.index, { cwd: link }, { limit: 50 }, NO_LIVE, new ToolChildren(deps.index));
	if (listed.status === "rejected") throw new Error(listed.rejection.message);
	return listed.page.items.map((row) => row.session.sessionId);
}

test("a fork of a session the bridge made under the real path stays beside it: the terminal, /resume and the bridge list it", async () => {
	const source = writeSession(dirs.forCwd(link), linkedSession("made"));
	const forked = await fork("made");

	expect(dirname(forked.path)).toBe(dirname(source));
	expect(await terminalLists()).toEqual(expect.arrayContaining(["made", forked.id]));
	expect(await inSessionLists()).toEqual(expect.arrayContaining(["made", forked.id]));
	expect(await bridgeLists()).toEqual(expect.arrayContaining(["made", forked.id]));
});

test("the fork of a session the bridge made can be renamed and deleted", async () => {
	writeSession(dirs.forCwd(link), linkedSession("made"));
	const forked = await fork("made");
	const bin = join(env.root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "trash"), `#!/bin/sh\n/bin/mv "$1" ${env.root}/\n`);
	chmodSync(join(bin, "trash"), 0o755);
	process.env.PATH = bin;

	expect(await renameStored(deps, forked.id, "the fork")).toEqual({ status: "accepted" });
	expect(await removeStored(deps, forked.id, async () => {})).toEqual({ status: "accepted" });
	expect(await bridgeLists()).toEqual(["made"]);
	expect(await terminalLists()).toEqual(["made"]);
});

test("a fork of a session Pi's SDK made under the symlink path stays beside it, where Pi's own fork goes", async () => {
	const source = writeSession(SessionManager.create(link).getSessionDir(), linkedSession("linked"));
	const forked = await fork("linked");

	expect(dirname(forked.path)).toBe(dirname(source));
	expect(dirname(forked.path)).toBe(SessionManager.open(source).getSessionDir());
	expect((await SessionManager.list(link)).map((info) => info.id)).toEqual(
		expect.arrayContaining(["linked", forked.id]),
	);
	expect(await bridgeLists()).toEqual(expect.arrayContaining(["linked", forked.id]));
});
