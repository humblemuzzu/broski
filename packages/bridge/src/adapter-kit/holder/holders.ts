/**
 * The holders under one root, as a bridge finds them at start and as `broski stop` ends them all. Each lives in a
 * directory of its own (`HolderLink.launch`), and a session's holder is the one whose `holder.json` names the session.
 */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HolderLink, type Reached } from "./link";
import { type HelloFrame, isRecord, metaOf } from "./protocol";

export function holderDirs(root: string): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => join(root, entry.name));
	} catch {
		return [];
	}
}

/** `holder.json` as written, when it is readable at all; the backend checks its version and fields. */
export function metaRecord(dir: string): Readonly<Record<string, unknown>> | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(metaOf(dir), "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** The directory of the holder whose agent holds `sessionId` now, by what each `holder.json` says. */
export function holderDirFor(root: string, sessionId: string): string | undefined {
	return holderDirs(root).find((dir) => metaRecord(dir)?.sessionId === sessionId);
}

/**
 * The processes the holders under `root` say they and their agent (`childKey` in `holder.json`) are, for a sweep of
 * stray bridge processes to leave alone. Only ever read to spare a process, never to signal one: a pid on disk may
 * belong to anyone by now.
 */
export function holderPids(root: string, childKey: string): ReadonlySet<number> {
	const pids = new Set<number>();
	for (const dir of holderDirs(root)) {
		const meta = metaRecord(dir);
		if (typeof meta?.pid === "number") pids.add(meta.pid);
		const child = meta?.[childKey];
		if (typeof child === "number") pids.add(child);
	}
	return pids;
}

/** A directory whose holder answers nothing is left over from one that is gone: removed, and nobody is signalled. */
export function removeStale(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// A holder that was ending removes it at the same moment.
	}
}

/** Every holder an earlier bridge left: its session `adopt`ed when this bridge can read its `holder.json`, else stopped. */
export async function adoptLeftHolders<Meta>(
	root: string,
	readMeta: (dir: string) => Meta | undefined,
	adopt: (meta: Meta) => Promise<void>,
): Promise<void> {
	const adoptions = holderDirs(root).map(async (dir) => {
		const meta = readMeta(dir);
		if (meta !== undefined) return adopt(meta);
		const attached = await HolderLink.connect(dir);
		if (attached === "absent") removeStale(dir);
		else if (typeof attached !== "string") await attached.link.stop();
	});
	await Promise.all(adoptions.map((adoption) => adoption.catch(() => undefined)));
}

/**
 * The holder in `dir`, attached; undefined when none runs there. A directory nothing listens in is left over and goes;
 * a holder that accepts but does not greet may still run its agent (`silent`), and one ending its agent (`stopping`)
 * runs it until it has: both are returned, so the caller never starts the agent a second time; one whose hello
 * `accepts` refuses (another version, another session) is asked to stop, since this bridge cannot take it over.
 */
export async function attachHolder(
	dir: string,
	accepts: (hello: HelloFrame) => boolean,
): Promise<Exclude<Reached, "absent"> | undefined> {
	if (!existsSync(dir)) return undefined;
	const attached = await HolderLink.connect(dir);
	if (attached === "absent") {
		removeStale(dir);
		return undefined;
	}
	if (attached === "silent" || attached === "stopping" || accepts(attached.hello)) return attached;
	await attached.link.stop();
	return undefined;
}

/** Resolves true once the holder in `dir` has ended and removed its directory, false if it is still there after `ms`. */
export async function holderGone(dir: string, ms: number): Promise<boolean> {
	const until = Date.now() + ms;
	while (existsSync(dir)) {
		if (Date.now() >= until) return false;
		await new Promise((resolve) => setTimeout(resolve, 50).unref());
	}
	return true;
}

/**
 * Asks every holder under `root` to stop its agent, whatever version it is, and waits until each has; how many did. One
 * already stopping its agent is counted and left to finish.
 */
export async function stopHolders(root: string): Promise<number> {
	const stopped = await Promise.all(
		holderDirs(root).map(async (dir) => {
			const attached = await HolderLink.connect(dir);
			if (attached === "absent") removeStale(dir);
			if (attached === "stopping") return true;
			if (typeof attached === "string") return false;
			await attached.link.stop();
			return true;
		}),
	);
	return stopped.filter(Boolean).length;
}
