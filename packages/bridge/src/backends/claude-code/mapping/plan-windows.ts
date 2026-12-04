/**
 * A `rate_limit_event` as a reading of Claude's plan (D14): the windows the API response named, as the CLI reported
 * them. The declared fields describe one window (`rateLimitType`, `utilization`, `resetsAt`); the runtime also carries
 * `unifiedWindows`, which `sdk.d.ts` does not declare (2.1.336: `{five_hour?, seven_day?, seven_day_overage_included?}`,
 * each `{utilization, resetsAt, status?}`, built from the response's headers), naming every window the response
 * reported, so a reading the weekly window leads still says where the five-hour one stands. `utilization` is a
 * fraction and `resetsAt` epoch seconds in both. Extra usage (`overage`, `seven_day_overage_included`) is no plan window.
 */

import type { SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { UsageSpan, UsageWindow } from "../../../contract";

const PLAN_WINDOWS: Readonly<Record<string, { readonly span: UsageSpan; readonly scope?: string }>> = {
	five_hour: { span: "five_hour" },
	seven_day: { span: "week" },
	seven_day_opus: { span: "week", scope: "Opus" },
	seven_day_sonnet: { span: "week", scope: "Sonnet" },
};

const Reported = z.looseObject({
	utilization: z.number().finite(),
	resetsAt: z.number().finite().nonnegative().optional().catch(undefined),
});

const UNIFIED_NAMES = ["five_hour", "seven_day"] as const;
const Unified = z.looseObject({
	unifiedWindows: z.looseObject({
		five_hour: Reported.optional().catch(undefined),
		seven_day: Reported.optional().catch(undefined),
	}),
});

function windowOf(name: string, reported: z.infer<typeof Reported>): UsageWindow | undefined {
	const known = Object.hasOwn(PLAN_WINDOWS, name) ? PLAN_WINDOWS[name] : undefined;
	if (known === undefined) return undefined;
	return {
		id: name,
		...known,
		usedPercent: Math.min(100, Math.max(0, Math.round(reported.utilization * 1000) / 10)),
		...(reported.resetsAt !== undefined && { resetsAt: Math.round(reported.resetsAt * 1000) }),
	};
}

/** The plan windows one event reports; none when it reports no utilization of one. */
export function planWindowsOf(info: SDKRateLimitInfo): UsageWindow[] {
	const windows = new Map<string, UsageWindow>();
	const unified = Unified.safeParse(info);
	for (const name of UNIFIED_NAMES) {
		const reported = unified.success ? unified.data.unifiedWindows[name] : undefined;
		const window = reported === undefined ? undefined : windowOf(name, reported);
		if (window !== undefined) windows.set(name, window);
	}
	const declared = Reported.safeParse(info);
	const named = info.rateLimitType;
	if (named !== undefined && !windows.has(named) && declared.success) {
		const window = windowOf(named, declared.data);
		if (window !== undefined) windows.set(named, window);
	}
	return [...windows.values()];
}
