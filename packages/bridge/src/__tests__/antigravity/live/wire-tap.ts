/**
 * The wire tap, which the backend starts in place of `agy` (`wire-log.ts` writes the script that runs it): it starts
 * the real `agy` with the same arguments, folder and environment, in the live profile (`profile.ts` `tappedArgs`),
 * passes every line both ways unchanged (stderr included), and appends each line to `<log dir>/<its pid>.jsonl`, with
 * the milliseconds since it started, before it passes the line on: whatever either side has received is in the log. On
 * the live front (`--process-per-session`) a `session/new` or `session/load` and its answer are each logged with the
 * pids of agy's children at that moment, so the worker a session got is what appeared between the two. The tap exits as
 * `agy` did, with its code or by its signal, so the backend sees what it would have seen of `agy` itself.
 *
 *   bun wire-tap.ts <agy> <log dir> <profile dir> [agy's arguments…]
 */

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../adapter-kit/bounded-json";
import { childrenOf } from "./processes";
import { agyProfile, tappedArgs } from "./profile";

const [agy, logDir, profileDir, ...args] = process.argv.slice(2);
if (agy === undefined || logDir === undefined || profileDir === undefined) {
	throw new Error("usage: bun wire-tap.ts <agy> <log dir> <profile dir> [args…]");
}

const log = join(logDir, `${process.pid}.jsonl`);
const started = performance.now();
const startedAt = Date.now();
const encoder = new TextEncoder();

function note(record: Record<string, unknown>): void {
	appendFileSync(log, `${JSON.stringify({ at: Math.round(performance.now() - started), ...record })}\n`);
}

/** Calls `line` with each whole line `from` carries, its LF dropped, then with what is left at its end. */
async function lines(from: ReadableStream<Uint8Array>, line: (text: string, last: boolean) => Promise<void>) {
	const decoder = new TextDecoder();
	let partial = "";
	for await (const chunk of from) {
		partial += decoder.decode(chunk, { stream: true });
		const whole = partial.split("\n");
		partial = whole.pop() ?? "";
		for (const text of whole) await line(text, false);
	}
	if (partial !== "") await line(partial, true);
}

function parsed(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

const profile = agyProfile(profileDir);
const child = Bun.spawn([agy, ...tappedArgs(args, profile)], {
	stdin: "pipe",
	stdout: "pipe",
	stderr: "pipe",
	...(args[0] === "conversations" && { env: { ...process.env, HOME: profile.root } }),
});
note({ start: { pid: child.pid, args, startedAt } });

const toAgent = async (text: string) => {
	child.stdin.write(encoder.encode(text));
	await child.stdin.flush();
};
const toClient = (text: string) =>
	new Promise<void>((done) => {
		process.stdout.write(text, () => done());
	});

const SESSION_OPENS = new Set(["session/new", "session/load"]);
const isFront = args.includes("--process-per-session");
/** The ids of the session opens sent to the front that agy has not answered yet. */
const opening = new Set<unknown>();

function logged(from: "client" | "agent", text: string, withChildren = false): void {
	if (text.trim() === "") return;
	note({
		from,
		line: text.replace(/\r$/, ""),
		...(withChildren && { children: childrenOf(child.pid).map(({ pid }) => pid) }),
	});
}

async function fromClient(text: string, last: boolean): Promise<void> {
	const message = parsed(text);
	const opens = isFront && message?.id !== undefined && SESSION_OPENS.has(String(message.method));
	if (opens) opening.add(message?.id);
	logged("client", text, opens);
	await toAgent(last ? text : `${text}\n`);
}

async function fromAgent(text: string, last: boolean): Promise<void> {
	const message = parsed(text);
	const opened = message !== undefined && message.method === undefined && opening.delete(message.id);
	logged("agent", text, opened);
	await toClient(last ? text : `${text}\n`);
}

/** A pipe that breaks as `agy` or the backend goes ends that direction; the exit is still `agy`'s. */
void lines(Bun.stdin.stream(), fromClient)
	.then(() => child.stdin.end())
	.catch(() => undefined);
const agentDone = lines(child.stdout, fromAgent).catch(() => undefined);
const stderrDone = lines(child.stderr, async (text, last) => {
	process.stderr.write(last ? text : `${text}\n`);
}).catch(() => undefined);
await child.exited;
await Promise.all([agentDone, stderrDone]);
note({ exit: { code: child.exitCode, signal: child.signalCode } });
if (child.signalCode !== null) process.kill(process.pid, child.signalCode);
process.exit(child.exitCode ?? 1);
