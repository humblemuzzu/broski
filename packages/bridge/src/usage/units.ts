/** The units plan services speak, as the meters want them. */

/** An ISO 8601 time as epoch milliseconds; undefined for anything else. */
export function epochMs(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const at = Date.parse(value);
	return Number.isNaN(at) ? undefined : at;
}

export function percent(value: number): number {
	return Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
}
