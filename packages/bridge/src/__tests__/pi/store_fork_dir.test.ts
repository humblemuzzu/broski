/**
 * Where the store writes a fork: where Pi's own fork of the session goes, the directory Pi derives from the cwd the
 * session's header names, which Pi resolves but does not follow through symlinks (pi-coding-agent 1.8.0
 * `dist/core/session-manager.js:293-298, 665, 1385`).
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CatalogFeed } from "../../backends/pi/catalog-feed";
import { NO_LIVE } from "../../backends/pi/store/list";
import { forkStored } from "../../backends/pi/store/mutations";
import { piSessionDirs } from "../../backends/pi/store/session-dir";
import { SessionIndex } from "../../backends/pi/store/session-index";
import { createPiTestEnv, type PiTestEnv } from "./helpers/pi-test-env";
import { itemsOfEntryStub, SessionBuilder, T0, textBlock, writeSession } from "./store_fixtures";

let env: PiTestEnv;

beforeEach(() => {
	env = createPiTestEnv();
	delete process.env.PI_CODING_AGENT_SESSION_DIR;
});

afterEach(() => {
	env.dispose();
});

test("a fork of a session whose cwd is a symlink is written where Pi's own fork goes, and Pi lists it there", async () => {
	const link = join(env.root, "link-to-project");
	symlinkSync(env.cwd, link);
	const builder = new SessionBuilder({ id: "linked", cwd: link, version: 3 });
	builder.user("question", 100);
	builder.assistant([textBlock("answer")], 200);
	const piDir = SessionManager.create(link).getSessionDir();
	const source = writeSession(piDir, builder);
	const dirs = piSessionDirs(env.agentDir);
	const index = new SessionIndex(dirs);
	const deps = { index, dirs, catalog: new CatalogFeed({ emit: () => {} }), now: () => T0, itemsOf: itemsOfEntryStub };

	const forked = await forkStored(deps, "linked", undefined, NO_LIVE);
	if (forked.status === "rejected") throw new Error(forked.rejection.message);
	const found = await index.find(forked.session.sessionId);

	expect(found && dirname(found.path)).toBe(SessionManager.open(source).getSessionDir());
	expect((await SessionManager.list(link)).map((info) => info.id)).toContain(forked.session.sessionId);
});
