/** What the tests of the run a phone's template starts share (`terminal_prompt_*.test.ts`). */

import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extensionEntry } from "../../../backends/pi/terminal/install";
import type { AgentEvent } from "../../../contract";
import { type LiveSession, promptInput } from "../../../contract/testing/conformance-harness";
import type { LiveRig } from "./live-rig";
import { TEMPLATE_NAME } from "./pi-world";
import { PROVIDER } from "./scenarios";
import type { Terminal } from "./terminal-rig";
import type { Watched } from "./terminal-rigs";

const LATE_EXTENSION = join(import.meta.dir, "late-input-extension.ts");

/** The terminal loads the link, then `late-input-extension.ts`, whose `input` handler so runs after the link's. */
function loadAfterLink(t: LiveRig): void {
	const path = join(t.world.env.agentDir, "settings.json");
	const settings = JSON.parse(readFileSync(path, "utf8"));
	settings.extensions = [...settings.extensions, extensionEntry(t.world.env.agentDir), LATE_EXTENSION];
	writeFileSync(path, JSON.stringify(settings, null, 2));
}

/** A watched terminal session whose Pi loaded `late-input-extension.ts` after the link, as checked. */
export async function watchedAfterLink(
	rigs: { watched(prepare?: (t: LiveRig) => void): Promise<Watched> },
	prepare: (t: LiveRig) => void = () => undefined,
) {
	const watched = await rigs.watched((t) => {
		loadAfterLink(t);
		prepare(t);
	});
	const paths = watched.terminal.session.resourceLoader.getExtensions().extensions.map((extension) => extension.path);
	const link = extensionEntry(watched.t.world.env.agentDir);
	expect(paths.filter((path) => path === link)).toEqual([link]);
	expect(paths.indexOf(link)).toBeLessThan(paths.indexOf(LATE_EXTENSION));
	return watched;
}

/** A 1×1 PNG: Pi keeps its bytes, since it needs no conversion or resize (`dist/utils/image-resize-core.js:53-63`). */
export const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/**
 * The phone sends the driver's template with `args`, and the pixel when `withPixel`; the terminal answers that it
 * started. Its `clientRequestId`.
 */
export async function sendTemplate(live: LiveSession, args: string, withPixel = false): Promise<string> {
	const clientRequestId = crypto.randomUUID();
	const attachments = withPixel
		? [{ kind: "image" as const, mimeType: "image/png", data: PIXEL, name: "pixel.png" }]
		: [];
	const input = promptInput(args, "start", clientRequestId, { attachments, command: `prompt:${TEMPLATE_NAME}` });
	expect(await live.control.prompt(input)).toEqual({ status: "accepted", disposition: "started" });
	return clientRequestId;
}

/** Each user message since `mark`: its text and its `clientRequestId`. */
export function usersSince(live: LiveSession, mark: number): [string, string | undefined][] {
	return live
		.events()
		.slice(mark)
		.flatMap((event: AgentEvent): [string, string | undefined][] =>
			event.type === "user_message" ? [[event.text, event.clientRequestId]] : [],
		);
}

export async function until(done: () => boolean): Promise<void> {
	while (!done()) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** The terminal's model has no key until the returned function puts it back. */
export async function withoutKey(t: LiveRig, terminal: Terminal): Promise<() => Promise<void>> {
	const models = join(t.world.env.agentDir, "models.json");
	const kept = readFileSync(models, "utf8");
	const refresh = () => terminal.session.modelRuntime.refresh({ providers: [PROVIDER], allowNetwork: false });
	writeFileSync(models, kept.replace(`"apiKey":"scripted-key"`, `"apiKey":"$BROSKI_TEST_NO_SUCH_KEY"`));
	await refresh();
	return async () => {
		writeFileSync(models, kept);
		await refresh();
	};
}
