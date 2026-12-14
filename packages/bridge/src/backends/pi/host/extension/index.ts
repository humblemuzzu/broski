// broski-host-extension v4: written by the Broski bridge for the `pi` processes it starts (`pi --mode rpc -e <this file>`).
//
// It never loads in a `pi` you start yourself. In the bridge's own `pi` it asks the phone before a tool runs when the
// session's permissions mode says so, writes the session records the bridge hands it (`broski.*` custom entries),
// passes on the background tasks other extensions announce (`broski:tasks` on Pi's event bus) and the questions they
// ask (`broski:questions`), gives the model its own way to ask them (the `broski_ask` tool), keeps the process on the
// one session the bridge opened it for, and tells the model how the phone draws answers: at the end of the system
// prompt of a session the phone starts, and as a message in one it takes over, so a session's system prompt never
// changes and its prompt cache stays warm. It tells the phone when Pi does not trust the session's folder, so the
// folder's own Pi resources are not loaded, as Pi tells its terminal user.
import { getCurrentSystemMessage, type JsonObject, validateToolArguments } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	hasTrustRequiringProjectResources,
	type SessionEntry,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { ASK_TOOL, askOnPhone, offerAsk, parsed, registerAsk } from "./ask";

const COMMAND = "broski-host";
const ASK_PREFIX = "broski-permission:";
/** The event bus channel an extension asks questions on (`docs/architecture/backends/pi/extension-hints.md`). */
const QUESTIONS = "broski:questions";
const RECORD_PREFIX = "broski.";
const PERMISSIONS = "broski.permissions";
/** The event bus channel an extension announces its background tasks on, and the status key that carries them out. */
const TASKS = "broski:tasks";
/** The flag the bridge passes its note in (`PROMPT_NOTE_FLAG` in `host/install.ts`), and the prompt section it fills. */
const PROMPT_NOTE_FLAG = "broski-prompt-note";
const PROMPT_NOTE_SECTION = "broski_phone";
/** The hidden message that carries the note into a session begun elsewhere. */
const PROMPT_NOTE_MESSAGE = "broski.phone_note";

/**
 * How another extension says its own questions tool reaches the phone, which makes `broski_ask` a second: it emits
 * `ASK_TOOL_ANNOUNCE` as it loads, or calls `claim()` on the `ASK_TOOL_PROBE` sent at session start. A tool's name says
 * nothing: one that draws with `ctx.ui.custom` gets `undefined` in `pi --mode rpc` and never reaches the phone.
 */
const ASK_TOOL_ANNOUNCE = "broski:ask-tool";
const ASK_TOOL_PROBE = "broski:probe-ask-tool";

const UNTRUSTED =
	"Pi does not trust this folder, so this session runs without the folder's own Pi settings, extensions, skills, " +
	"prompt templates and MCP servers. To trust it, run pi in this folder in a terminal and use /trust; Pi loads them " +
	"in the sessions it starts after that.";

const UNANSWERED = "The permission request ended before it was answered.";
const DENIED = "The user denied this tool call.";
const FAULT = "The permission check failed, so the tool call was blocked.";

interface Permissions {
	mode: "off" | "ask";
	allowed: Set<string>;
}

type Verdict = { decision: "allow" | "allow_session"; input?: JsonObject } | { decision: "deny"; message?: string };

function permissionsOf(data: unknown): Permissions | undefined {
	if (typeof data !== "object" || data === null || !("mode" in data)) return undefined;
	const { mode } = data;
	if (mode !== "off" && mode !== "ask") return undefined;
	const tools = "allowedTools" in data && Array.isArray(data.allowedTools) ? data.allowedTools : [];
	return { mode, allowed: new Set(tools.filter((name): name is string => typeof name === "string")) };
}

function lastPermissions(entries: readonly SessionEntry[]): Permissions {
	for (let at = entries.length - 1; at >= 0; at--) {
		const entry = entries[at];
		const found = entry?.type === "custom" && entry.customType === PERMISSIONS ? permissionsOf(entry.data) : undefined;
		if (found) return found;
	}
	return { mode: "off", allowed: new Set() };
}

/** For a value `JSON.parse` made, which holds nothing but JSON. */
function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verdictOf(answer: string): Verdict | undefined {
	const value = parsed(answer);
	if (!isObject(value)) return undefined;
	const { decision, input, message } = value;
	if (decision === "deny") return { decision, ...(typeof message === "string" && { message }) };
	if (decision !== "allow" && decision !== "allow_session") return undefined;
	return isObject(input) ? { decision, input } : { decision };
}

/** Pi checks no input a `tool_call` handler edits, so an edit is checked here as Pi checks the model's own arguments. */
function checkedInput(pi: ExtensionAPI, event: ToolCallEvent, edited: JsonObject): Record<string, unknown> {
	const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
	if (tool === undefined) return edited;
	return validateToolArguments(tool, {
		type: "toolCall",
		id: event.toolCallId,
		name: event.toolName,
		arguments: edited,
	});
}

/** In place: the tool call holds this object, and a later handler or the tool itself reads it. */
function replaceInput(event: ToolCallEvent, input: Record<string, unknown>): void {
	for (const key of Object.keys(event.input)) Reflect.deleteProperty(event.input, key);
	Object.assign(event.input, input);
}

/** The session's permissions: what the phone is asked before a tool runs, and the records that change it. */
class PermissionGate {
	private permissions: Permissions = { mode: "off", allowed: new Set() };

	constructor(private readonly pi: ExtensionAPI) {}

	load(entries: readonly SessionEntry[]): void {
		this.permissions = lastPermissions(entries);
	}

	record(customType: string, data: unknown): void {
		if (customType === PERMISSIONS) this.permissions = permissionsOf(data) ?? this.permissions;
		this.pi.appendEntry(customType, data);
	}

	async check(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
		const { toolName } = event;
		if (this.permissions.mode === "off" || toolName === ASK_TOOL || this.permissions.allowed.has(toolName))
			return undefined;
		try {
			return await this.ask(event, ctx);
		} catch {
			return { block: true, reason: FAULT };
		}
	}

	private async ask(
		event: ToolCallEvent,
		ctx: ExtensionContext,
		problem?: string,
	): Promise<ToolCallEventResult | undefined> {
		const request = {
			toolCallId: event.toolCallId,
			parentToolCallId: event.parentToolCallId,
			toolName: event.toolName,
			input: event.input,
			cwd: ctx.cwd,
			problem,
		};
		const answer = await ctx.ui.input(`${ASK_PREFIX}${JSON.stringify(request)}`, undefined, { signal: ctx.signal });
		if (answer === undefined) return { block: true, reason: UNANSWERED };
		const verdict = verdictOf(answer);
		if (verdict === undefined) return { block: true, reason: FAULT };
		if (verdict.decision === "deny") return { block: true, reason: verdict.message?.trim() || DENIED };
		if (verdict.input !== undefined) {
			try {
				replaceInput(event, checkedInput(this.pi, event, verdict.input));
			} catch (error) {
				return this.ask(event, ctx, error instanceof Error ? error.message : String(error));
			}
		}
		if (verdict.decision === "allow_session" && !this.permissions.allowed.has(event.toolName)) {
			const allowedTools = [...this.permissions.allowed, event.toolName];
			this.record(PERMISSIONS, { mode: this.permissions.mode, allowedTools });
		}
		return undefined;
	}
}

/**
 * The sections the session's system prompt already has, replayed from its system messages; undefined before its first
 * run. Each holds its rendered text, `<name>\n…\n</name>` (pi-coding-agent 1.10.0 `dist/core/system-prompt.js:122-126`).
 */
function recordedSections(ctx: ExtensionContext): Record<string, string | null> | undefined {
	const system = systemMessagesOf(ctx);
	return system.length === 0 ? undefined : (getCurrentSystemMessage(system)?.sections ?? {});
}

function systemMessagesOf(ctx: ExtensionContext) {
	return ctx.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
}

/** A recorded section's own text, which Pi wraps again when the section is set. */
function sectionText(name: string, rendered: string): string | undefined {
	const open = `<${name}>\n`;
	const close = `\n</${name}>`;
	return rendered.startsWith(open) && rendered.endsWith(close) ? rendered.slice(open.length, -close.length) : undefined;
}

function noteSent(ctx: ExtensionContext): boolean {
	return ctx.sessionManager
		.getBranch()
		.some((entry) => entry.type === "custom_message" && entry.customType === PROMPT_NOTE_MESSAGE);
}

/**
 * A changed system prompt is a new prompt to the provider, so a session's cached conversation would be read again in
 * full. A session that has the note keeps it as recorded, a session the phone starts gets it, and a session begun
 * without it gets it once as a hidden message after the person's prompt.
 */
function placeNote(
	sections: Record<string, string>,
	ctx: ExtensionContext,
	note: string,
): { message: { customType: string; content: string; display: false } } | undefined {
	const recorded = recordedSections(ctx);
	const kept = recorded?.[PROMPT_NOTE_SECTION];
	const keptText = typeof kept === "string" ? sectionText(PROMPT_NOTE_SECTION, kept) : undefined;
	if (keptText !== undefined) {
		sections[PROMPT_NOTE_SECTION] = keptText;
		return undefined;
	}
	if (note === "") return undefined;
	if (recorded === undefined) {
		sections[PROMPT_NOTE_SECTION] = note;
		return undefined;
	}
	if (noteSent(ctx)) return undefined;
	return { message: { customType: PROMPT_NOTE_MESSAGE, content: note, display: false } };
}

/**
 * Pi's own test before it warns its terminal user (pi-coding-agent 1.10.0
 * `dist/modes/interactive/interactive-mode.js:3641-3648`): the folder holds what needs trust, and Pi was not given it.
 */
function warnIfUntrusted(ctx: ExtensionContext): void {
	if (!ctx.isProjectTrusted() && hasTrustRequiringProjectResources(ctx.sessionManager.getCwd())) {
		ctx.ui.notify(UNTRUSTED, "warning");
	}
}

export default function broskiHost(pi: ExtensionAPI): void {
	const gate = new PermissionGate(pi);
	let ui: ExtensionContext["ui"] | undefined;
	let phoneAsk = false;
	const claim = () => {
		phoneAsk = true;
	};
	pi.events.on(ASK_TOOL_ANNOUNCE, claim);

	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
		gate.load(ctx.sessionManager.getEntries());
		pi.events.emit(ASK_TOOL_PROBE, { claim });
		offerAsk(pi, systemMessagesOf(ctx), phoneAsk);
		warnIfUntrusted(ctx);
	});
	pi.events.on(TASKS, (tasks) => {
		try {
			ui?.setStatus(TASKS, JSON.stringify(tasks ?? []));
		} catch {
			// A list JSON cannot hold (a cycle) has nothing to pass on, and the extension that sent it must not see a throw.
		}
	});
	pi.events.on(QUESTIONS, (request) => {
		if (ui !== undefined) askOnPhone(ui, request);
	});
	pi.on("tool_call", (event, ctx) => gate.check(event, ctx));
	registerAsk(pi);

	notePrompts(pi);
	takeRecords(pi, gate);
	keepSession(pi);
}

function notePrompts(pi: ExtensionAPI): void {
	pi.registerFlag(PROMPT_NOTE_FLAG, { description: "Used by the Broski bridge.", type: "string" });
	pi.on("before_agent_start", (event, ctx) => {
		const note = pi.getFlag(PROMPT_NOTE_FLAG);
		return placeNote(event.systemPromptOptions.sections, ctx, typeof note === "string" ? note : "");
	});
}

function takeRecords(pi: ExtensionAPI, gate: PermissionGate): void {
	pi.registerCommand(COMMAND, {
		description: "Used by the Broski bridge.",
		handler: async (args) => {
			const value = parsed(args);
			const customType = isObject(value) ? value.customType : undefined;
			if (!isObject(value) || typeof customType !== "string" || !customType.startsWith(RECORD_PREFIX)) {
				throw new Error("not a Broski record");
			}
			gate.record(customType, value.data);
		},
	});
}

function keepSession(pi: ExtensionAPI): void {
	const stay = { cancel: true } as const;
	pi.on("session_before_switch", (_event, ctx) => {
		ctx.ui.notify("The phone keeps this session open here; start another one from the phone.", "warning");
		return stay;
	});
	pi.on("session_before_fork", (_event, ctx) => {
		ctx.ui.notify("The phone keeps this session open here; fork it from the phone.", "warning");
		return stay;
	});
}
