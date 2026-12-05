/**
 * The world of a terminal's permission ask, from the hook request to the adapter's watch-only session and back: the
 * receiver holds the session open as the core does, and a person's answer goes to that open session's `answer`. The
 * session is held by a terminal REPL the CLI's register last read as idle, so only a raised ask makes it read as
 * written.
 */

import { afterEach, beforeEach } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TerminalAskHandler } from "../../../backends/claude-code/ports/terminal";
import type {
	ActionResult,
	Interaction,
	InteractionAnswer,
	OpenResult,
	SessionSnapshot,
	SinkRecord,
} from "../../../contract";
import { createTerminalHookReceiver } from "../../../server/cc-terminal-hook";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";
import { assistant, prompt, text, turnDuration } from "./lines";
import { type StandInClaude, standInClaude } from "./register";
import { type TerminalRig, terminalRig } from "./rig";

export let home: ClaudeHome;
export let rig: TerminalRig;
export let sessionId: string;
export let holds: string[];
export let terminal: StandInClaude;
let transcript: string;
let handler: TerminalAskHandler | undefined;
let viewed: OpenResult | undefined;
let holdCount: number;
let watchedByAPhone: boolean;
let opens: OpenResult[];
export const ids = { allow: "allow-once", deny: "deny-once", stop: "deny-and-stop" };

export function append(...lines: object[]): void {
	for (const line of lines) appendFileSync(transcript, `${JSON.stringify(line)}\n`);
}

export function useHookWorld(): void {
	beforeEach(async () => {
		home = createClaudeHome({ git: false });
		sessionId = crypto.randomUUID();
		const dir = join(home.configDir, "projects", "-test-project");
		mkdirSync(dir, { recursive: true });
		transcript = join(dir, `${sessionId}.jsonl`);
		writeFileSync(transcript, "");
		append(prompt("earlier prompt"), assistant("msg_0", text("earlier answer"), { index: 0 }), turnDuration());
		handler = undefined;
		viewed = undefined;
		holdCount = 0;
		watchedByAPhone = false;
		opens = [];
		holds = [];
		terminal = await standInClaude(home.configDir, sessionId, { status: "idle" });
		rig = terminalRig(home, { terminal: { hookAsks: (next) => (handler = next) } });
		await rig.watch.start();
	});

	afterEach(async () => {
		await rig.watch.dispose();
		terminal.end();
		home.cleanup();
	});
}

/** A phone keeps `open` as it does a session it shows: the receiver's hold reuses it and its release keeps it open. */
export function watchAsAPhone(open: OpenResult): void {
	viewed = open;
	watchedByAPhone = true;
}

export function receiver() {
	const made = createTerminalHookReceiver({
		hold: async (ref) => {
			holds.push(`hold ${ref.sessionId}`);
			const now = viewed ?? (await openLikeTheBackend(ref.sessionId));
			if (viewed === undefined) {
				opens.push(now);
				if (now.status === "accepted") viewed = now;
			}
			holdCount += 1;
			return now;
		},
		release: (ref) => {
			holds.push(`release ${ref.sessionId}`);
			holdCount -= 1;
			if (holdCount === 0 && viewed?.status === "accepted" && !watchedByAPhone) {
				void viewed.session.close();
				viewed = undefined;
			}
		},
		log: () => undefined,
	});
	if (handler === undefined) throw new Error("the adapter gave no handler at start");
	made.setHandler(handler);
	return made;
}

/** `backend.ts`'s `openSession`: a session a terminal is writing opens watch-only, never resumed. */
async function openLikeTheBackend(id: string): Promise<OpenResult> {
	if (!rig.hosted.has(id) && (await rig.watch.writing(id))) return rig.open(id);
	throw new Error("the session would have been resumed in a host");
}

export function ask(overrides: Record<string, unknown> = {}, signal?: AbortSignal): Request {
	return new Request("http://127.0.0.1/cc-terminal-hook", {
		method: "POST",
		body: JSON.stringify({
			hook_event_name: "PermissionRequest",
			session_id: sessionId,
			transcript_path: transcript,
			cwd: home.projectDir,
			tool_name: "Bash",
			tool_input: { command: "rm -rf build" },
			...overrides,
		}),
		...(signal && { signal }),
	});
}

export function initialOf(): SessionSnapshot {
	const first = opens[0];
	if (first?.status !== "accepted") throw new Error("nothing was opened");
	return first.snapshot;
}

export const requested = (records: readonly SinkRecord[]): Interaction[] =>
	records.flatMap((r) => (r.event.type === "interaction_requested" ? [r.event.interaction] : []));

export async function pendingInteraction(count = 1): Promise<Interaction> {
	await rig.waitFor((records) => requested(records).length >= count, 5_000);
	const found = requested(rig.records)[count - 1];
	if (found === undefined) throw new Error("no interaction");
	return found;
}

/** The open the receiver's hold made, or the one a phone keeps: where the core sends a person's answer. */
export async function answer(given: InteractionAnswer): Promise<ActionResult> {
	const open = viewed ?? opens.at(-1);
	if (open?.status !== "accepted" || open.session.answer === undefined)
		throw new Error("no open session takes answers");
	return open.session.answer(given);
}

export const reply = (interaction: Interaction, optionId: string, message?: string): InteractionAnswer => ({
	interactionId: interaction.id,
	reply: { kind: "tool_permission", optionId, grantIds: [], ...(message !== undefined && { message }) },
});

export async function body(response: Promise<Response>): Promise<unknown> {
	return (await response).json();
}

export const types = (records: readonly SinkRecord[]) => records.map((record) => record.event.type);
