import type { PlanId, UsageWindow } from "../contract";

/**
 * A window as measured at `readAt`, for a source that hands on a reading taken earlier; the read's own time when
 * absent.
 */
export interface WindowReading {
	readonly window: UsageWindow;
	readonly readAt?: number;
}

/** What one read of a plan found: its windows, or why there are none this time. */
export type PlanReading =
	| { readonly windows: readonly WindowReading[]; readonly tier?: string }
	| { readonly problem: string; readonly tier?: string };

/** One plan's service. `read` answers undefined when the plan has no sign-in on this machine. */
export interface PlanSource {
	readonly plan: PlanId;
	readonly displayName: string;
	read(): Promise<PlanReading | undefined>;
}
