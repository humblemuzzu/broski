/**
 * What the host does with each frame of its CLI beyond showing it: run boundaries (D8), the queue's lifecycle (D9),
 * the model, the mode, the asks' withdrawals, the catalogue's news and the subagents' ends. What a frame shows is the
 * mapper's.
 */

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { MAX_TEXT_CHARS, type SessionId, type UsageWindow } from "../../../contract";
import { clip } from "../bounds";
import { imageAttachmentId } from "../ids";
import { isRecord } from "../json";
import { base64ImageOf } from "../mapping/images";
import { planWindowsOf } from "../mapping/plan-windows";
import type { AskDesk } from "../ports/asks";
import type { CatalogueAccess } from "../ports/catalogue";
import type { SessionEmitter } from "../ports/live";
import type { FrameMapper, MappedEvent, MappingPort } from "../ports/mapping";
import type { CommandLifecycle } from "../ports/sdk";
import { asCommandLifecycle } from "../sdk/lifecycle";
import type { ChildRouter } from "./child-router";
import type { LiveImageCache } from "./image-cache";
import type { InputQueue } from "./queue";
import type { RunTracker } from "./run-tracker";
import type { SessionSettings } from "./settings";

type SystemFrame = Extract<SDKMessage, { type: "system" }>;
type EntryFrame = Extract<SDKMessage, { type: "user" | "assistant" }>;

/** A frame of the main thread, not of a subagent: a background agent's frames go on between the main thread's turns. */
function mainThread(frame: EntryFrame | Extract<SDKMessage, { type: "stream_event" }>): boolean {
	return frame.parent_tool_use_id === null && !("agent_id" in frame && frame.agent_id !== undefined);
}

export interface FrameDeps {
	readonly live: SessionEmitter;
	readonly runs: RunTracker;
	readonly queue: InputQueue;
	readonly children: ChildRouter;
	readonly desk: AskDesk;
	readonly settings: SessionSettings;
	readonly mapping: MappingPort;
	readonly mapper: () => FrameMapper;
	readonly catalogue: CatalogueAccess;
	readonly cwd: string;
	readonly emitMapped: (events: readonly MappedEvent[]) => void;
	/** The CLI wrote the session's file: a resume finds it. */
	readonly persisted: () => void;
	/** A run begins that no send of ours started (a wake-up turn, a background task). */
	readonly systemRun: () => void;
	readonly endRun: () => void;
	readonly cancelledBeforeStart: () => void;
	/** Asks the CLI to stop the run again. */
	readonly stopAgain: () => void;
	/** The conversation goes on under the session the CLI's next frame names (`/clear`). */
	readonly conversationReset: (sessionId: SessionId) => void;
	/** The plan windows a `rate_limit_event` reported (D14). */
	readonly planReading: (windows: readonly UsageWindow[]) => void;
	readonly sessionId: () => SessionId;
	/** A send this bridge made in this session (the owner journal, D10). */
	readonly ownedSend: (uuid: string) => boolean;
	readonly images?: LiveImageCache;
}

export class FrameHandler {
	/** A `conversation_reset` came: the next frame naming another session names the one the conversation went on as. */
	private resetting = false;

	constructor(private readonly deps: FrameDeps) {}

	handle(frame: SDKMessage): void {
		const named = "session_id" in frame ? frame.session_id : undefined;
		if (this.resetting && named !== undefined && named !== this.deps.sessionId()) {
			this.resetting = false;
			this.deps.conversationReset(named);
		}
		const lifecycle = asCommandLifecycle(frame);
		if (lifecycle) {
			this.lifecycle(lifecycle);
			return;
		}
		switch (frame.type) {
			case "system":
				this.system(frame);
				return;
			case "result":
				this.result(frame);
				return;
			case "assistant":
			case "user":
				if (frame.type === "user") this.userFrame(frame);
				this.entry(frame);
				if (mainThread(frame)) this.inTurn();
				break;
			case "stream_event":
				if (mainThread(frame)) this.inTurn();
				break;
			case "conversation_reset":
				this.resetting = true;
				return;
			case "rate_limit_event": {
				const windows = planWindowsOf(frame.rate_limit_info);
				if (windows.length > 0) this.deps.planReading(windows);
				break;
			}
			default:
				break;
		}
		this.show(frame);
	}

	/**
	 * A Stop's turn ends its run at its result: a background task the Stop spared (`perTaskStopAffordance`, D9) keeps the
	 * CLI from `idle` until it ends, and what the CLI does then is a turn, and a run, of its own.
	 */
	private result(frame: Extract<SDKMessage, { type: "result" }>): void {
		const outcome = this.deps.mapping.turnOutcome(frame);
		this.deps.runs.noteTurn(outcome);
		this.show(frame);
		if (outcome.kind === "aborted" && this.deps.runs.current?.aborting) this.deps.endRun();
	}

	private system(frame: SystemFrame): void {
		const { deps } = this;
		switch (frame.subtype) {
			case "session_state_changed":
				this.state(frame.state);
				return;
			case "init":
				deps.persisted();
				deps.settings.modelFromInit(frame.model);
				deps.settings.modeFromFrame(frame.permissionMode);
				this.unsentTurn();
				this.inTurn();
				break;
			case "status":
				if (frame.permissionMode !== undefined) deps.settings.modeFromFrame(frame.permissionMode);
				break;
			case "elicitation_complete":
				deps.desk.elicitationComplete(frame.elicitation_id);
				break;
			case "commands_changed":
				deps.catalogue.invalidate(deps.cwd);
				break;
			case "task_notification":
				deps.children.taskEnded(frame.task_id, frame.status);
				break;
			default:
				break;
		}
		this.show(frame);
	}

	/**
	 * A send of this bridge's own comes back only in a holder's replay, ahead of the turn it began (D32): with no run
	 * active, it begins the run under way.
	 */
	private userFrame(frame: Extract<SDKMessage, { type: "user" }>): void {
		const { uuid } = frame;
		if (!this.deps.runs.current && uuid !== undefined && this.deps.ownedSend(uuid)) this.deps.systemRun();
		this.cacheFrameImages(frame);
	}

	/**
	 * The CLI began the run's turn. A Stop asked for before that reached the CLI ahead of the message it was meant for
	 * (the receipt then lists nothing), so it is asked for again now that there is a turn to stop.
	 */
	private began(): void {
		const { runs } = this.deps;
		if (runs.markStarted() && runs.current?.aborting) this.deps.stopAgain();
	}

	/** A frame of a main-thread turn: the turn is under way until its `result`. */
	private inTurn(): void {
		this.deps.runs.markInTurn();
		this.began();
	}

	/**
	 * Every turn opens with `init`, not always after `running`: the turn a background agent's end wakes, the CLI never
	 * having gone `idle`, may bring `init` alone (`subagent-background.jsonl`). With no run active, either begins a run
	 * nobody sent (D8).
	 */
	private unsentTurn(): void {
		if (!this.deps.runs.current) this.deps.systemRun();
	}

	private state(state: "idle" | "running" | "requires_action"): void {
		if (state === "idle") {
			this.deps.endRun();
			return;
		}
		if (state === "running") this.unsentTurn();
		this.began();
	}

	/** Every main-thread `user` and `assistant` frame is a chain entry under its own uuid (D26). */
	private entry(frame: EntryFrame): void {
		if (mainThread(frame) && frame.uuid !== undefined) this.deps.runs.noteEntry(frame.uuid);
	}

	private lifecycle(frame: CommandLifecycle): void {
		const { queue, live, runs } = this.deps;
		if (frame.state === "started" || frame.state === "completed") {
			const delivered = queue.settleSteered(frame.commandUuid);
			if (delivered) live.emit(delivered.event);
			if (frame.state === "started") this.inTurn();
			return;
		}
		if (frame.state !== "cancelled") return;
		const run = runs.current;
		if (run?.aborting) {
			if (!run.started) this.deps.cancelledBeforeStart();
			return;
		}
		const dropped = queue.settleSteered(frame.commandUuid);
		if (dropped && dropped.text !== "") {
			live.emit({ type: "input_returned", texts: [clip(dropped.text, MAX_TEXT_CHARS)] });
		}
	}

	private show(frame: SDKMessage): void {
		this.deps.emitMapped(this.deps.mapper().map(frame));
	}

	private cacheFrameImages(frame: Extract<SDKMessage, { type: "user" }>): void {
		const cache = this.deps.images;
		const sessionId = this.deps.sessionId();
		const uuid = frame.uuid;
		const content = frame.message.content;
		if (cache === undefined || !uuid || !Array.isArray(content)) return;
		content.forEach((block, blockIndex) => {
			const top = base64ImageOf(block);
			if (top !== undefined) {
				cache.put(sessionId, imageAttachmentId(uuid, blockIndex), top);
				return;
			}
			if (isRecord(block) && block.type === "tool_result" && Array.isArray(block.content)) {
				block.content.forEach((inner, innerIndex) => {
					const nested = base64ImageOf(inner);
					if (nested !== undefined) cache.put(sessionId, imageAttachmentId(uuid, blockIndex, innerIndex), nested);
				});
			}
		});
	}
}
