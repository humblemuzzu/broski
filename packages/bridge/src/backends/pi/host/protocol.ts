/**
 * What the bridge and its extension in a hosted `pi` (`./extension/index.ts`) say to each other, over Pi's own RPC:
 * the extension's permission request is an `input` dialog whose title holds the call as JSON, answered with the
 * human's verdict as JSON text (pi-coding-agent 1.10.0 `docs/rpc-extension-ui.md:65-79, 176-180`); the questions another
 * extension asks on `broski:questions` travel the same way, answered with the answers as JSON text; a record reaches
 * the extension as its command, sent as a prompt, which Pi runs at once even mid-run (`docs/rpc-commands.md:31`).
 */

import { z } from "zod";
import type { JsonValue } from "../../../contract";
import type { BroskiRecord } from "../broski-entries";
import { AskedQuestions } from "../ui/questions-dialog";

/** The extension's command; a prompt that names it is the bridge's, never the phone's. */
export const HOST_COMMAND = "broski-host";

const ASK_PREFIX = "broski-permission:";

const PermissionAsk = z.object({
	toolCallId: z.string(),
	/** The call that made this one through `ctx.executeTool()`. */
	parentToolCallId: z.string().optional(),
	toolName: z.string(),
	input: z.unknown(),
	cwd: z.string(),
	/** Why the human's edit of the input was refused, when this asks again. */
	problem: z.string().optional(),
});
export type PermissionAsk = z.output<typeof PermissionAsk>;

/** The call an `input` dialog's title asks about; undefined for any other dialog. */
export function permissionAskOf(title: string): PermissionAsk | undefined {
	if (!title.startsWith(ASK_PREFIX)) return undefined;
	try {
		const parsed = PermissionAsk.safeParse(JSON.parse(title.slice(ASK_PREFIX.length)));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

const QUESTIONS_PREFIX = "broski-questions:";

/** `run`: the dialog is bound to its tool call's signal, so Pi ends it with the run (`extension/ask.ts`). */
const QuestionsAsk = z.object({ title: z.string().optional(), questions: AskedQuestions, run: z.boolean().optional() });
export type QuestionsAsk = z.output<typeof QuestionsAsk>;

/** An `input` dialog the bridge's extension opened for questions, whether or not they can be read. */
export function isQuestionsAsk(title: string): boolean {
	return title.startsWith(QUESTIONS_PREFIX);
}

/** The questions an `input` dialog's title carries; undefined for any other dialog, or questions that cannot be read. */
export function questionsAskOf(title: string): QuestionsAsk | undefined {
	if (!isQuestionsAsk(title)) return undefined;
	try {
		const parsed = QuestionsAsk.safeParse(JSON.parse(title.slice(QUESTIONS_PREFIX.length)));
		return parsed.success ? parsed.data : undefined;
	} catch {
		return undefined;
	}
}

export type PermissionVerdict =
	| { readonly decision: "allow" | "allow_session"; readonly input?: JsonValue }
	| { readonly decision: "deny"; readonly message: string };

export function verdictText(verdict: PermissionVerdict): string {
	return JSON.stringify(verdict);
}

/** The prompt text that has the extension append `record` to the session. */
export function recordCommand(record: BroskiRecord): string {
	return `/${HOST_COMMAND} ${JSON.stringify(record)}`;
}
