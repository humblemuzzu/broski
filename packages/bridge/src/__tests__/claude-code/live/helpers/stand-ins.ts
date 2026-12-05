/**
 * Stand-ins for the catalogue, the mapping, the asks and the store, so the hosts are tested without the other parts.
 * Each does the least the host needs and nothing it does not.
 */

import type { CanUseTool, OnElicitation, SDKMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { rejected } from "../../../../adapter-kit/rejections";
import type {
	AskDesk,
	AskDeskFactory,
	AskHost,
	CatalogueAccess,
	ClaudeSdk,
	FrameMapper,
	MappedEvent,
	MappingPort,
	Ownership,
	PromptRecord,
	SessionStore,
	StoredSession,
} from "../../../../backends/claude-code/ports";
import type {
	ActionResult,
	ModeAxis,
	ModelId,
	ModelSummary,
	NewSessionResult,
	Rejected,
	RunOutcome,
	SessionGetResult,
	SessionId,
} from "../../../../contract";
import { EXPECTED_CLAUDE_CLI_VERSION } from "../../../../server/claude-code-backend";

/** The answer of a stand-in part that the test under way never reaches. */
function notBuilt(what: string): Rejected {
	return rejected("unsupported", `not built yet: ${what}`);
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

function model(id: string, isDefault: boolean): ModelSummary {
	return {
		id,
		displayName: id,
		thinking: { options: EFFORTS.map((value) => ({ value })) },
		isDefault,
	};
}

export const STAND_IN_MODELS: readonly ModelSummary[] = [
	model("default", true),
	model("opus", false),
	model("sonnet", false),
	model("haiku", false),
];

export const STAND_IN_AXIS: ModeAxis = {
	id: "permissions",
	label: "Permissions",
	options: ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"].map((value) => ({
		value,
		label: value,
	})),
	defaultValue: "default",
};

export interface StandInCatalogue extends CatalogueAccess {
	readonly observed: { cwd: string; version: string | undefined; mcpSent: boolean }[];
	readonly invalidated: (string | undefined)[];
	/** How many launches the CLI refused for the bridge's MCP server. */
	readonly refusals: { count: number };
	/** What `cliVersion` answers: the version this build expects unless a test names another. */
	version: string | undefined;
	/** Never blocked unless a test replaces it. */
	sideloadBlocked: () => Promise<boolean>;
}

/** Lists the four models and the six modes; a wire id resolves to the listed id `wires` names. */
export function standInCatalogue(wires: Readonly<Record<string, ModelId>> = {}): StandInCatalogue {
	const observed: StandInCatalogue["observed"] = [];
	const invalidated: (string | undefined)[] = [];
	const refusals = { count: 0 };
	const catalogue: StandInCatalogue = {
		observed,
		invalidated,
		refusals,
		version: EXPECTED_CLAUDE_CLI_VERSION,
		initialize: async () => notBuilt("stand-in catalogue: initialize"),
		observe: (cwd, init, mcpSent) => {
			observed.push({ cwd, version: init.claude_code_version, mcpSent });
		},
		invalidate: (cwd) => {
			invalidated.push(cwd);
		},
		models: async () => ({ status: "accepted", models: [...STAND_IN_MODELS] }),
		commands: async () => ({ status: "accepted", commands: [] }),
		modes: async () => ({ status: "accepted", modes: [STAND_IN_AXIS] }),
		model: async (_cwd, id) => STAND_IN_MODELS.find((candidate) => candidate.id === id),
		listedModelId: async (_cwd, wire) => wires[wire],
		cliVersion: async () => catalogue.version,
		sideloadBlocked: async () => false,
		sideloadRefused: () => {
			refusals.count += 1;
		},
		status: async () => ({ installed: true, auth: "unknown", usable: true, issues: [] }),
		dispose: async () => undefined,
	};
	return catalogue;
}

export function outcomeOf(result: SDKResultMessage): RunOutcome {
	if (result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools") {
		return { kind: "aborted" };
	}
	if (result.is_error) return { kind: "error", error: { code: "unknown", message: "the turn failed" } };
	return { kind: "completed" };
}

export interface StandInMapping extends MappingPort {
	readonly mapped: SDKMessage[];
	readonly noted: string[];
	readonly settled: ("completed" | "aborted")[];
	/** The session id each mapper was created for, in order. */
	readonly seeds: string[];
	/** True: `settle` throws, as a broken part of another lane would. */
	failSettle: boolean;
	/** Events `map` returns for each frame, to drive the host's routing. */
	script(events: (frame: SDKMessage) => readonly MappedEvent[]): void;
	/** Resolves once a frame of `type` has been mapped (now, if one has). */
	waitForFrame(type: SDKMessage["type"], timeoutMs?: number): Promise<void>;
}

/** A mapper that shows nothing unless a test scripts it: the host owns every event these tests check. */
export function standInMapping(): StandInMapping {
	const mapped: SDKMessage[] = [];
	const noted: string[] = [];
	const settled: ("completed" | "aborted")[] = [];
	const seeds: string[] = [];
	let scripted: (frame: SDKMessage) => readonly MappedEvent[] = () => [];
	const listeners = new Set<() => void>();
	const mapper: FrameMapper = {
		map: (frame) => {
			mapped.push(frame);
			for (const listener of [...listeners]) listener();
			return scripted(frame);
		},
		noteSend: (uuid) => {
			noted.push(uuid);
		},
		settle: (outcome) => {
			settled.push(outcome);
			if (state.failSettle) throw new Error("the mapper is broken");
			return [];
		},
	};
	const state = { failSettle: false };
	return {
		get failSettle() {
			return state.failSettle;
		},
		set failSettle(value: boolean) {
			state.failSettle = value;
		},
		mapped,
		noted,
		settled,
		seeds,
		script: (events) => {
			scripted = events;
		},
		waitForFrame: (type, timeoutMs = 15_000) => frameMapped(mapped, listeners, type, timeoutMs),
		createMapper: (seed) => {
			seeds.push(seed.sessionId);
			return mapper;
		},
		turnOutcome: outcomeOf,
	};
}

/** Resolves once `mapped` holds a frame of `type`, checking again at each mapping `listeners` hears of. */
function frameMapped(
	mapped: readonly SDKMessage[],
	listeners: Set<() => void>,
	type: SDKMessage["type"],
	timeoutMs: number,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const check = () => {
			if (!mapped.some((frame) => frame.type === type)) return;
			clearTimeout(timer);
			listeners.delete(check);
			resolve();
		};
		const timer = setTimeout(() => {
			listeners.delete(check);
			reject(new Error(`no ${type} frame within ${timeoutMs} ms`));
		}, timeoutMs);
		listeners.add(check);
		check();
	});
}

export interface StandInDesk {
	readonly factory: AskDeskFactory;
	readonly hosts: AskHost[];
	readonly withdrawn: string[];
	readonly elicitationsCompleted: string[];
	expired: number;
}

/** A desk that waits for the CLI to withdraw every ask, as the stub does: it never answers for anyone. */
export function standInDesk(): StandInDesk {
	const state: StandInDesk = {
		hosts: [],
		withdrawn: [],
		elicitationsCompleted: [],
		expired: 0,
		factory: (host: AskHost): AskDesk => {
			state.hosts.push(host);
			const canUseTool: CanUseTool = (_tool, _input, options) =>
				new Promise((resolve) => {
					options.signal.addEventListener("abort", () => resolve({ behavior: "deny", message: "withdrawn" }), {
						once: true,
					});
				});
			const onElicitation: OnElicitation = (_request, options) =>
				new Promise((resolve) => {
					options.signal.addEventListener("abort", () => resolve({ action: "cancel" }), { once: true });
				});
			return {
				canUseTool,
				onElicitation,
				answer: () => notBuilt("stand-in desk: answer"),
				elicitationComplete: (id) => {
					state.elicitationsCompleted.push(id);
				},
				withdrawRun: (runId) => {
					state.withdrawn.push(runId);
				},
				expireAll: () => {
					state.expired += 1;
				},
			};
		},
	};
	return state;
}

export interface StandInOwnership extends Ownership {
	readonly claimed: string[];
	readonly prompts: { sessionId: string; uuid: string; record: PromptRecord }[];
}

export function standInOwnership(): StandInOwnership {
	const claimed: string[] = [];
	const prompts: StandInOwnership["prompts"] = [];
	return {
		claimed,
		prompts,
		load: async () => undefined,
		origin: (sessionId) => (claimed.includes(sessionId) ? "broski" : "external"),
		claim: async (sessionId) => {
			claimed.push(sessionId);
		},
		notePrompt: async (sessionId, uuid, record) => {
			prompts.push({ sessionId, uuid, record });
		},
		prompt: (sessionId, uuid) => prompts.find((p) => p.sessionId === sessionId && p.uuid === uuid)?.record,
	};
}

export interface StandInStore extends SessionStore {
	readonly invalidated: SessionId[];
	readonly announced: SessionId[];
	/** Sessions the stand-in knows, for `locate`; real runs add theirs through the SDK. */
	readonly known: Map<SessionId, { cwd: string; modelId?: string }>;
	/** The overlay row at each `announce`, to see what the catalogue would have read. */
	readonly rows: { sessionId: SessionId; status: string | undefined; cut: string | null | undefined }[];
}

/** `locate` and `lastChainUuid` read the real session files through the SDK port; everything else is not built. */
export function standInStore(sdk: ClaudeSdk): StandInStore {
	const known = new Map<SessionId, { cwd: string; modelId?: string }>();
	const invalidated: SessionId[] = [];
	const announced: SessionId[] = [];
	const rows: StandInStore["rows"] = [];
	const no = (what: string): Rejected => notBuilt(`stand-in store: ${what}`);
	const locate = async (sessionId: SessionId): Promise<StoredSession | Rejected> => {
		const info = await sdk.getSessionInfo(sessionId, known.get(sessionId) && { dir: known.get(sessionId)?.cwd });
		if (!info) return rejected("not_found", `no session ${sessionId}`);
		return {
			sessionId,
			cwd: info.cwd,
			path: "",
			origin: "broski",
			lastModified: info.lastModified,
		};
	};
	return {
		invalidated,
		announced,
		known,
		rows,
		list: async () => no("list"),
		get: async (sessionId) => knownSummary(known, sessionId),
		transcript: async () => no("transcript"),
		attachment: async () => no("attachment"),
		locate,
		lastChainUuid: async (sessionId) => {
			const dir = known.get(sessionId)?.cwd;
			const chain = await sdk.getSessionMessages(sessionId, dir === undefined ? undefined : { dir });
			return chain.at(-1)?.uuid ?? null;
		},
		rename: async (): Promise<ActionResult> => no("rename"),
		fork: async (): Promise<NewSessionResult> => no("fork"),
		remove: async (): Promise<ActionResult> => no("remove"),
		announce: async (sessionId, live) => {
			announced.push(sessionId);
			const row = live.row(sessionId);
			rows.push({ sessionId, status: row?.status, cut: row?.cut?.lastUuidBefore });
		},
		invalidate: (sessionId) => {
			invalidated.push(sessionId);
		},
		dispose: () => undefined,
	};
}

/** An idle session of this bridge's for one the stand-in knows (a child, by its parent), with its model. */
function knownSummary(known: StandInStore["known"], sessionId: SessionId): SessionGetResult {
	if (!known.has(sessionId.split("/")[0] ?? "")) return rejected("not_found", `no session ${sessionId}`);
	const modelId = known.get(sessionId)?.modelId;
	return {
		status: "accepted",
		summary: {
			session: { backend: "claude-code", sessionId },
			updatedAt: 1,
			status: "idle",
			origin: "broski",
			...(modelId !== undefined && { modelId }),
		},
	};
}
