/**
 * A host ends (idle grace, `end`) and counts as hosted until its process is gone, up to `PROCESS_END_DEADLINE_MS`
 * later: until then the CLI's register still names that process, which is this bridge's own and never another writer of
 * the session (adapter README D28).
 */

import { afterEach, expect, test } from "bun:test";
import { FakeQuery } from "../helpers/fake-query";
import { flush, promptOf, tempProject } from "./helpers/fake-host";
import { idle, init, running } from "./helpers/frames";
import { fakeRig } from "./helpers/rig";

const projects: { remove: () => void }[] = [];

afterEach(() => {
	for (const project of projects.splice(0)) project.remove();
});

test("a host still ending counts as hosted until its process is gone", async () => {
	const query = new FakeQuery();
	const rig = fakeRig([query]);
	const project = tempProject();
	projects.push(project);
	const live = await rig.openNew(project.dir);
	const id = live.ref.sessionId;
	await live.control.prompt(promptOf("hello"));
	query.push(running(), init(), idle());
	await flush();
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => (release = resolve));
	const close = query.close.bind(query);
	query.close = () => void gate.then(close);
	await live.close();
	const ending = rig.live.end(id);
	await flush();
	expect(rig.live.isHosted(id)).toBe(true);
	release();
	await ending;
	expect(rig.live.isHosted(id)).toBe(false);
	await rig.dispose();
});
