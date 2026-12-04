/** Why sessions started from the phone may run without broski_notify (D5), as `status()` tells it. */

import type { ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import type { StatusIssue } from "../../../contract";

/** Honoured from managed settings only (`sdk.d.ts` `Settings.disableSideloadFlags`): another source's does not count. */
export function sideloadBlockedBy(resolved: ResolvedSettings): boolean {
	return (
		resolved.effective.disableSideloadFlags === true && resolved.provenance.disableSideloadFlags?.source === "managed"
	);
}

export const SIDELOAD_BLOCKED: StatusIssue = {
	severity: "warning",
	message:
		"broski_notify is off: your organization's managed settings set disableSideloadFlags, which refuses a Claude Code session that brings Broski's MCP server, so sessions start without it.",
};

export const MCP_NOT_APPLIED: StatusIssue = {
	severity: "warning",
	message:
		"broski_notify is not active in a session started from the phone: Claude Code did not take Broski's MCP server at launch.",
};
