/**
 * The one mode axis, `permissions`, whose values are the SDK's `PermissionMode`s (D13). Its listing (labels, which
 * values a model offers) is `modes.ts`; this is what a value is checked against.
 */

import type {
	PermissionMode,
	ResolvedSettings,
	ResolveSettingsOptions,
	Settings,
} from "@anthropic-ai/claude-agent-sdk";
import type { ModeAxisId } from "../../contract";

export interface SettingsReader {
	resolveSettings(options?: ResolveSettingsOptions): Promise<ResolvedSettings>;
	filterEscalatingDefaultMode(resolved: ResolvedSettings): Settings;
}

export const PERMISSIONS_AXIS: ModeAxisId = "permissions";

/** A new session's mode when the phone names none (D13); always passed, since an omitted mode is not `default` (D5). */
export const DEFAULT_PERMISSION_MODE: PermissionMode = "default";

const MODES: { readonly [M in PermissionMode]: true } = {
	default: true,
	acceptEdits: true,
	plan: true,
	auto: true,
	dontAsk: true,
	bypassPermissions: true,
};

/** In the order the phone lists them: `auto` only when a model `supportsAutoMode`, which `modes.ts` decides. */
export const PERMISSION_MODES: readonly PermissionMode[] = [
	"default",
	"acceptEdits",
	"plan",
	"auto",
	"dontAsk",
	"bypassPermissions",
];

export function isPermissionMode(value: string): value is PermissionMode {
	return Object.hasOwn(MODES, value);
}

/**
 * A mode as the CLI reports it (`init`, `status`, a `set_permission_mode` answer): `manual` is the CLI's name for
 * `default` (its `--permission-mode` choices list `manual` and not `default`); `sdk.mjs` maps it the same way.
 */
export function reportedPermissionMode(value: string): PermissionMode | undefined {
	const mode = value === "manual" ? "default" : value;
	return isPermissionMode(mode) ? mode : undefined;
}

export interface PermissionSettings {
	/** `permissions.defaultMode` as the CLI honours it; `default` when unset, filtered out or disabled. */
	readonly defaultMode: PermissionMode;
	/** Never offered, and bypass's flag never passed: what the settings disable, and bypass where the uid forbids it. */
	readonly disabled: ReadonlySet<PermissionMode>;
}

/**
 * One in-process read (no CLI probe) of what the settings say about modes: the default through the SDK's trust-tier
 * filter, which drops a repo-committed escalating mode as the CLI does, and the modes turned off, read as the 2.1.336
 * binary reads them (`disableAutoMode` at the top or under `permissions`, `permissions.disableBypassPermissionsMode`).
 */
export async function permissionSettings(
	sdk: SettingsReader,
	cwd: string | undefined,
	mayBypass: boolean,
): Promise<PermissionSettings> {
	const resolved = await sdk
		.resolveSettings(cwd !== undefined ? { cwd } : { settingSources: ["user"] })
		.catch(() => undefined);
	const effective = resolved?.effective;
	const disabled = new Set<PermissionMode>();
	if (effective?.disableAutoMode === "disable" || effective?.permissions?.disableAutoMode === "disable")
		disabled.add("auto");
	if (!mayBypass || effective?.permissions?.disableBypassPermissionsMode === "disable")
		disabled.add("bypassPermissions");
	const configured = resolved ? sdk.filterEscalatingDefaultMode(resolved).permissions?.defaultMode : undefined;
	const defaultMode =
		configured !== undefined && isPermissionMode(configured) && !disabled.has(configured)
			? configured
			: DEFAULT_PERMISSION_MODE;
	return { defaultMode, disabled };
}
