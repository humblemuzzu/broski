/**
 * Antigravity's plan usage, read from the official `agy usage --json` subcommand (agy 1.5.22+).
 * Readings are kept for `AGY_USAGE_KEEP_MS` because `agy usage` initializes MCP/plugins on startup (upstream #2169;
 * about 7.1 s measured on 1.5.30). A bucket whose remaining quota agy does not know comes without `remaining_fraction`
 * (agy 1.5.28) and shows no window, and informational groups without metered buckets (agy 1.5.30) contribute none. The
 * plan tier name comes from what `agy` last reported over ACP.
 */

import { z } from "zod";
import { MAX_NAME_CHARS, MAX_USAGE_WINDOWS, type UsageSpan, type UsageWindow } from "../contract";
import { clip } from "../contract/clip";
import type { PlanReading, PlanSource, WindowReading } from "./plan-source";
import type { UsageSystem } from "./system";
import { epochMs, percent } from "./units";

export const AGY_USAGE_TIMEOUT_MS = 30_000;
export const AGY_USAGE_KEEP_MS = 5 * 60_000;

const Bucket = z.object({
	id: z.string().min(1),
	window: z.string().optional().catch(undefined),
	remaining_fraction: z.number().finite().min(0).max(1).optional().catch(undefined),
	reset_time: z.string().optional().catch(undefined),
	disabled: z.boolean().optional().catch(undefined),
});
type Bucket = z.infer<typeof Bucket>;

const Group = z.object({
	name: z.string().optional().catch(undefined),
	buckets: z
		.array(z.unknown())
		.nullish()
		.transform((value) => value ?? []),
});

const UsageOutput = z.object({
	status: z.string(),
	command: z.object({
		name: z.literal("usage"),
		data: z.object({
			groups: z.array(Group),
		}),
	}),
});

const WINDOW_SPANS: Readonly<Record<string, UsageSpan>> = {
	"5h": "five_hour",
	weekly: "week",
};

const SUFFIX_SPANS: ReadonlyArray<readonly [string, UsageSpan]> = [
	["-5h", "five_hour"],
	["-weekly", "week"],
];

const GROUP_SCOPES: ReadonlyArray<readonly [string, string]> = [
	["gemini", "Gemini"],
	["3p", "Claude and GPT"],
];

const GROUP_NAME_SCOPES: Readonly<Record<string, string>> = {
	"gemini models": "Gemini",
	"claude and gpt models": "Claude and GPT",
};

export interface AntigravityUsageOptions {
	readonly cliPath: () => string | undefined;
	readonly plan: () => string | undefined;
}

export function antigravitySource(system: UsageSystem, options: AntigravityUsageOptions): PlanSource {
	let cached: { readonly at: number; readonly windows: readonly WindowReading[] } | undefined;
	let inflight: Promise<PlanReading | undefined> | undefined;

	async function readFresh(cli: string, name: string | undefined): Promise<PlanReading | undefined> {
		const tier = name === undefined ? {} : { tier: name };
		const stdout = await system.run([cli, "usage", "--json"], AGY_USAGE_TIMEOUT_MS);
		if (stdout === undefined) {
			return name === undefined
				? undefined
				: { problem: "Antigravity could not read plan usage via `agy usage --json`.", ...tier };
		}
		const parsedOutput = UsageOutput.safeParse(parseJson(stdout));
		if (!parsedOutput.success || parsedOutput.data.status !== "SUCCESS") {
			return { problem: "Broski could not parse the output of `agy usage --json`.", ...tier };
		}
		const readAt = system.now();
		const windows = windowsFromGroups(parsedOutput.data.command.data.groups, readAt).map((window) => ({
			window,
			readAt,
		}));
		cached = { at: readAt, windows };
		return { windows, ...tier };
	}

	return {
		plan: "antigravity",
		displayName: "Antigravity",
		read(): Promise<PlanReading | undefined> {
			const cli = options.cliPath();
			if (cli === undefined) return Promise.resolve(undefined);
			const name = options.plan();
			const tier = name === undefined ? {} : { tier: name };
			const now = system.now();
			if (cached !== undefined && now - cached.at < AGY_USAGE_KEEP_MS) {
				return Promise.resolve({ windows: cached.windows, ...tier });
			}
			inflight ??= readFresh(cli, name).finally(() => {
				inflight = undefined;
			});
			return inflight;
		},
	};
}

export function windowsFromGroups(
	groups: ReadonlyArray<{ readonly name?: string; readonly buckets: readonly unknown[] }>,
	readAt: number,
): UsageWindow[] {
	return groups
		.flatMap((group) =>
			group.buckets.flatMap((raw) => {
				const parsed = Bucket.safeParse(raw);
				return parsed.success ? windowOf(parsed.data, group.name, readAt) : [];
			}),
		)
		.sort((a, b) => placeOf(a) - placeOf(b))
		.slice(0, MAX_USAGE_WINDOWS);
}

function windowOf(bucket: Bucket, groupName: string | undefined, readAt: number): UsageWindow[] {
	if (bucket.disabled === true || bucket.remaining_fraction === undefined) return [];
	const span = spanOf(bucket);
	if (span === undefined) return [];
	const scope = scopeOf(bucket.id, groupName);
	const resetsAt = epochMs(bucket.reset_time);
	return [
		{
			id: clip(bucket.id, MAX_NAME_CHARS),
			span,
			...(scope !== "" && { scope: clip(scope, MAX_NAME_CHARS) }),
			usedPercent: percent((1 - bucket.remaining_fraction) * 100),
			// Unused buckets carry the Unix epoch as reset_time.
			...(resetsAt !== undefined && resetsAt > readAt && { resetsAt: Math.round(resetsAt) }),
		},
	];
}

function spanOf(bucket: Bucket): UsageSpan | undefined {
	if (bucket.window !== undefined && bucket.window in WINDOW_SPANS) return WINDOW_SPANS[bucket.window];
	return SUFFIX_SPANS.find(([suffix]) => bucket.id.endsWith(suffix))?.[1];
}

function scopeOf(bucketId: string, groupName: string | undefined): string {
	const normalized = groupName?.trim().toLowerCase();
	if (normalized !== undefined && normalized in GROUP_NAME_SCOPES) return GROUP_NAME_SCOPES[normalized] ?? "";
	const suffix = SUFFIX_SPANS.find(([end]) => bucketId.endsWith(end))?.[0];
	const prefix = suffix === undefined ? "" : bucketId.slice(0, -suffix.length);
	return GROUP_SCOPES.find(([known]) => known === prefix)?.[1] ?? groupName?.trim() ?? prefix;
}

function placeOf(window: UsageWindow): number {
	const group = GROUP_SCOPES.findIndex(([, scope]) => scope === window.scope);
	const span = SUFFIX_SPANS.findIndex(([, kind]) => kind === window.span);
	return (
		(group === -1 ? GROUP_SCOPES.length : group) * SUFFIX_SPANS.length + (span === -1 ? SUFFIX_SPANS.length : span)
	);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
