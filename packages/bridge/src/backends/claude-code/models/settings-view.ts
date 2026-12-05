/**
 * What of a settings file the catalogue can see change: all of it but `permissions.allow`. Claude Code appends to that
 * list itself, in the project's `.claude/settings.local.json`, on every "always allow" a person answers, and an allow
 * rule lists no model, command or mode (D7).
 */

import { readFileSync, statSync } from "node:fs";
import { isRecord } from "../json";
import { MAX_SETTINGS_BYTES } from "../terminal/hook-install";

const NO_SETTINGS = "{}";

/** The file as the catalogue sees it; a missing file reads as an empty one, a broken one as its text. */
export function catalogueView(path: string): string {
	let text: string;
	try {
		const { size, mtimeMs } = statSync(path);
		if (size > MAX_SETTINGS_BYTES) return `${size}:${mtimeMs}`;
		text = readFileSync(path, "utf8");
	} catch {
		return NO_SETTINGS;
	}
	try {
		return viewOf(JSON.parse(text)) ?? text;
	} catch {
		return text;
	}
}

function viewOf(settings: unknown): string | undefined {
	if (!isRecord(settings)) return undefined;
	const { permissions, ...rest } = settings;
	if (!isRecord(permissions)) return JSON.stringify(settings);
	const { allow: _allow, ...kept } = permissions;
	return JSON.stringify(Object.keys(kept).length === 0 ? rest : { ...rest, permissions: kept });
}
