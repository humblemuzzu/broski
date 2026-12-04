/**
 * The Antigravity conformance driver (contract README §14) on the real `agy`: each rule gets a
 * production backend of its own over one shared world (`live/world.ts`: temp folders, the wire tap, the account's
 * guard), so sessions seeded for one rule count for the next. A scenario is what the session's next prompt tells the
 * model (`scenarios.ts`, which declines what agy cannot play), a thinking one at the cheap model's highest level; a
 * hold is agy's question, which `release` answers; a permission run that ended unasked is explained from the wire
 * (`unasked`). What reached the model is read off the wire into agy: the text, command and images of the newest
 * `session/prompt` agy was sent for the session, the images named as the transcript names them, since names never
 * reach agy. No other client can run in an agy session live (`externalLive` is false),
 * none asks in a session it owns that the bridge could answer, and a run ends with the bridge, since the bridge's
 * front is its child. A session the backend answers `not_found` is explained from the wire (`unlistedWhy`).
 */

import { isRecord } from "../../../adapter-kit/bounded-json";
import type {
	AgentBackend,
	BackendHost,
	CommandsListResult,
	ImageContent,
	InteractionKind,
	PromptInput,
	SessionRef,
} from "../../../contract";
import { SessionRecorder } from "../../../contract/testing/conformance-harness";
import { allPages } from "../../../contract/testing/conformance-reads";
import type {
	ConformanceDriver,
	ConformanceFactory,
	DeliveredInput,
	Scenario,
} from "../../../contract/testing/conformance-types";
import { validReply } from "../../../contract/testing/example-replies";
import { Activity } from "../../claude-code/conformance/observed-backend";
import { eventually } from "../../helpers/workspace-rig";
import { describeTool, permissionsAsked, ranUnasked } from "../live/policy";
import { HARMLESS_COMMANDS } from "../live/safety";
import { paramsOf, resultOf, type WireLog } from "../live/wire-log";
import { AgyWorld, type LiveBackend } from "../live/world";
import { COMMAND_WORDS, instructionFor, REPLY } from "./scenarios";

/** agy may still send a usage or title update a moment after a turn has ended. */
const QUIET_MS = 1_500;

/** What every session's next prompt is told: its arranged scenario once, else to reply. */
class Steering {
	private readonly armed = new Map<string, string>();

	arm(sessionId: string, instruction: string): void {
		this.armed.set(sessionId, instruction);
	}

	readonly rewrite = (session: SessionRef, input: PromptInput): PromptInput => {
		const instruction = this.armed.get(session.sessionId) ?? REPLY;
		this.armed.delete(session.sessionId);
		return { ...input, text: input.command === undefined ? instruction : COMMAND_WORDS };
	};
}

interface Shared {
	readonly world: AgyWorld;
	readonly steering: Steering;
	readonly activity: Activity;
	start(host: BackendHost): Promise<LiveBackend>;
}

export class AntigravityConformanceDriver implements ConformanceDriver {
	readonly runsSurviveRestart = false;
	readonly forkAtItem = false;
	readonly cwd: string;
	readonly otherCwd: string;

	constructor(
		private readonly shared: Shared,
		private live: LiveBackend,
		private readonly timeoutMs: number,
	) {
		this.cwd = shared.world.cwd;
		this.otherCwd = shared.world.otherCwd;
	}

	/** Only the sessions still missing are made, each by a real prompt through the backend. */
	async seedSessions(cwd: string, count: number): Promise<void> {
		const listed = await allPages(this.live.backend, { cwd }, 200);
		for (let made = listed.length; made < count; made += 1) await this.seedOne(cwd);
	}

	async arrange(session: SessionRef, scenario: Scenario): Promise<boolean> {
		const instruction = instructionFor(scenario);
		if (instruction === undefined) return false;
		this.shared.steering.arm(session.sessionId, instruction);
		if (scenario.kind === "feature" && scenario.feature === "thinking")
			this.live.guarded.thinkDeeply(session.sessionId);
		return true;
	}

	/** agy sends no `session/request_permission` for a command its permission policy approves: it runs it unasked. */
	async unasked(session: SessionRef, kind: InteractionKind): Promise<string | undefined> {
		const { tap } = this.shared.world;
		if (kind !== "tool_permission" || permissionsAsked(tap, session.sessionId).length > 0) return undefined;
		const ran = ranUnasked(tap, session.sessionId);
		if (ran.length === 0) return "agy sent no session/request_permission and ran no tool";
		return `agy sent no session/request_permission: its own permission policy approved ${ran.map(describeTool).join("; ")}. On an agy whose policy asks before it runs a command, this rule runs`;
	}

	/** Answers the question the session's hold waits on, once agy has asked it. */
	async release(session: SessionRef): Promise<void> {
		const view = this.live.guarded.view(session.sessionId);
		const ask = await eventually(() => view?.snapshot().interactions[0], "the ask the hold waits on", this.timeoutMs);
		const answered = await view?.control?.answer({ interactionId: ask.id, reply: validReply(ask) });
		if (answered?.status !== "accepted")
			throw new Error(`the hold's ask was not answered: ${JSON.stringify(answered)}`);
	}

	quiesce(): Promise<void> {
		return this.shared.activity.settle(() => false, QUIET_MS);
	}

	delivered(session: SessionRef): Promise<DeliveredInput | undefined> {
		return deliveredInput(this.live.backend, this.shared.world.tap, session);
	}

	async runExternally(_session: SessionRef): Promise<boolean> {
		return false;
	}

	async restart(host: BackendHost): Promise<AgentBackend> {
		await this.live.backend.dispose();
		this.live = await this.shared.start(host);
		return ruleBackend(this.live.backend, this.shared.world.tap);
	}

	private async seedOne(cwd: string): Promise<void> {
		const recorder = new SessionRecorder(this.timeoutMs);
		const opened = await this.live.backend.open({ kind: "new", options: { cwd } }, recorder);
		if (opened.status === "rejected") throw new Error(`seeding: open was rejected: ${opened.rejection.message}`);
		const { session } = opened;
		const sent = await session.control?.prompt({
			clientRequestId: crypto.randomUUID(),
			mode: "start",
			text: REPLY,
			attachments: [],
		});
		if (sent?.status !== "accepted") throw new Error(`seeding: the prompt was not taken: ${JSON.stringify(sent)}`);
		await recorder.waitFor(
			(records) => records.find((record) => record.event.type === "run_finished"),
			"the seeded run",
		);
		await session.close();
	}
}

/**
 * The backend as the rules reach it: its commands listed with those known harmless to run on the account first (the
 * rule that runs a command runs the first one listed that starts a run, and the guard refuses to send any other,
 * `live/safety.ts`), and a session it does not find explained from the wire.
 */
function ruleBackend(backend: AgentBackend, tap: WireLog): AgentBackend {
	const harmless = (id: string) => (HARMLESS_COMMANDS.has(id) ? 0 : 1);
	return {
		...backend,
		listCommands: async (scope): Promise<CommandsListResult> => {
			const listed = await backend.listCommands(scope);
			if (listed.status === "rejected") return listed;
			return { ...listed, commands: [...listed.commands].sort((a, b) => harmless(a.id) - harmless(b.id)) };
		},
		getSession: async (ref) => {
			const found = await backend.getSession(ref);
			if (found.status === "rejected" && found.rejection.code === "not_found") {
				console.log(unlistedWhy(tap, ref.sessionId));
			}
			return found;
		},
	};
}

/** Why agy's newest listing lacks a session, as far as the wire shows: agy lists a conversation from its first prompt. */
function unlistedWhy(tap: WireLog, sessionId: string): string {
	const answer = resultOf(tap.exchanges("session/list").at(-1)?.answer);
	const rows: readonly unknown[] = Array.isArray(answer?.sessions) ? answer.sessions : [];
	if (rows.some((row) => isRecord(row) && row.sessionId === sessionId)) {
		return `agy's newest session/list names ${sessionId}, yet the backend found no such session`;
	}
	const prompts = tap.exchanges("session/prompt", sessionId);
	const finished = prompts.filter((prompt) => prompt.answer !== undefined).length;
	const unlisted = `agy's newest session/list (${rows.length} sessions) does not name ${sessionId}`;
	if (prompts.length === 0) return `${unlisted}, which the bridge never prompted`;
	if (finished === 0) {
		return `${unlisted}: agy answered none of its ${prompts.length} prompts, the restart having stopped agy mid-turn, so agy kept no conversation whose every turn was cut off`;
	}
	return `${unlisted}, though agy answered ${finished} of its ${prompts.length} prompts`;
}

async function deliveredInput(
	backend: AgentBackend,
	tap: WireLog,
	session: SessionRef,
): Promise<DeliveredInput | undefined> {
	const sent = tap.exchanges("session/prompt", session.sessionId).at(-1);
	if (sent === undefined) return undefined;
	const prompt = paramsOf(sent.request).prompt;
	const blocks: readonly unknown[] = Array.isArray(prompt) ? prompt : [];
	const text = blocks
		.flatMap((block) => (isRecord(block) && typeof block.text === "string" ? [block.text] : []))
		.join("");
	const listed = await backend.listCommands({ session });
	const commands = new Set(listed.status === "accepted" ? listed.commands.map((command) => command.id) : []);
	const named = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
	const command = named?.[1] !== undefined && commands.has(named[1]) ? named[1] : undefined;
	const names = await imageNames(backend, session);
	return {
		text: command === undefined ? text : (named?.[2] ?? "").trim(),
		attachments: blocks.flatMap(imageOf).map((image, index) => {
			const name = names[index];
			return name === undefined ? image : { ...image, name };
		}),
		...(command !== undefined && { command }),
	};
}

function imageOf(block: unknown): ImageContent[] {
	if (!isRecord(block) || block.type !== "image") return [];
	const { mimeType, data } = block;
	return typeof mimeType === "string" && typeof data === "string" ? [{ kind: "image", mimeType, data }] : [];
}

/** Image names never reach agy, so they come from the newest message's references in the transcript. */
async function imageNames(backend: AgentBackend, session: SessionRef): Promise<Array<string | undefined>> {
	const read = await backend.readTranscript(session, { limit: 200 });
	const message = read.status === "accepted" ? read.page.items.find((item) => item.kind === "user_message") : undefined;
	if (message?.kind !== "user_message") return [];
	return message.attachments.flatMap((attachment) => (attachment.kind === "image_ref" ? [attachment.name] : []));
}

export interface AntigravityConformanceKit {
	readonly factory: ConformanceFactory;
	/** Disposes every backend still running and removes the shared world's folders; call it once, after the rules. */
	dispose(): Promise<void>;
}

export function antigravityConformanceKit(timeoutMs: number): AntigravityConformanceKit {
	const steering = new Steering();
	const activity = new Activity();
	let shared: Shared | undefined;
	const sharedWorld = (): Shared => {
		if (shared !== undefined) return shared;
		const world = AgyWorld.create({ label: "conformance" });
		const start = (host: BackendHost) =>
			world.start({ host, rewrite: steering.rewrite, emitted: () => activity.touch() });
		shared = { world, steering, activity, start };
		return shared;
	};
	return {
		factory: async (host) => {
			const parts = sharedWorld();
			const live = await parts.start(host);
			return {
				backend: ruleBackend(live.backend, parts.world.tap),
				driver: new AntigravityConformanceDriver(parts, live, timeoutMs),
			};
		},
		dispose: async () => {
			await shared?.world.dispose();
		},
	};
}
