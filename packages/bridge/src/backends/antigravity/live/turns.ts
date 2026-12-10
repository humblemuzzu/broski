/**
 * A live session's turns: one run at a time, or the phone's compaction. A `start` while a run is on is refused `busy`. A
 * `steer` joins the run as a second `session/prompt`, as agy's ACP guide calls it: agy answers the prompt before it
 * `end_turn` at once, keeps the tools it was running, and streams on into the newest prompt's turn, whose answer ends
 * the run. agy refuses a prompt while one of its asks waits ("the running prompt is waiting for a permission or
 * question answer"), so a steer then is held until no ask is open, and one agy refuses that way is held again; a stop
 * hands every steer still held back to the person (`input_returned`). A run starts as its prompt is sent and finishes
 * when agy answers its last prompt, with what agy streamed in between, the chunks it still sends after a cancel
 * included. A daemon agy still runs as it ends a turn (a dev server) runs on past it; when it ends, agy reports it and
 * answers it with no prompt, which is a run of trigger `system` that ends as `wake.ts` says.
 */

import type { Clock } from "../../../adapter-kit/clock";
import { phoneText } from "../../../adapter-kit/phone-text";
import { ACCEPTED, rejected } from "../../../adapter-kit/rejections";
import type {
	ActionResult,
	AgentEvent,
	CompactionOutcome,
	PromptInput,
	PromptResult,
	Rejected,
	SessionSnapshot,
} from "../../../contract";
import type { PromptResult as PromptAnswer, SessionUpdate, TurnUsage } from "../acp/frames";
import type { AgentCall, RpcFailure, RpcResult } from "../acp/rpc";
import { toolState } from "../mapping/tools";
import type { AgyAsks } from "./asks";
import {
	type Compaction,
	compactionFinished,
	compactionOf,
	compactionOutcome,
	compactionPrompt,
	compactionWrote,
} from "./compaction-turn";
import { type Ended, lostRun, runEnded, WORKER_STOPPED } from "./outcomes";
import type { PhonePrompts } from "./phone-prompts";
import { ToolIds, TurnStream } from "./updates";
import { isStepOutput, Wake, type WakeBounds } from "./wake";

/** Accepted prompts remembered for a repeat of the same `clientRequestId`. */
const REMEMBERED_PROMPTS = 1_000;
/** agy's refusal of a prompt while an ask of the running prompt waits (agy 1.5.24). */
const WAITING_ON_ASK = "the running prompt is waiting for a permission or question answer";

/** A steer, and the prompt it became once it was shown as the person's message. */
interface Steer {
	readonly input: PromptInput;
	prompt?: readonly object[];
}

interface Run {
	readonly kind: "run";
	readonly runId: string;
	readonly stream: TurnStream;
	aborting: boolean;
	/** The run's `session/prompt`s agy has not answered: its first and each steer sent. */
	inFlight: number;
	/** Steers agy would refuse now, as one of its asks waits. */
	readonly held: Steer[];
	/** A run agy started itself, with no prompt: when it is over. */
	wake?: Wake;
}

type Turn = Run | Compaction;
type ChunkUpdate = Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" }>;

export interface TurnsDeps {
	readonly sessionId: string;
	readonly asks: AgyAsks;
	readonly prompts: PhonePrompts;
	readonly emit: (event: AgentEvent) => void;
	readonly snapshot: () => SessionSnapshot;
	readonly request: (prompt: readonly object[]) => Promise<RpcResult<PromptAnswer>>;
	readonly cancel: () => void;
	/** The commands agy announced for the session, once it has. */
	readonly commands: () => ReadonlySet<string> | undefined;
	/** The turn's token counts. */
	readonly turnUsage: (usage: TurnUsage) => void;
	/** A turn ended: what was read of the session is stale. Called before its end is emitted. */
	readonly ran: () => void;
	/** The person's prompt, as the transcript shows it, has started a run. */
	readonly sent: (text: string) => void;
	readonly clock: Clock;
	readonly wake: WakeBounds;
}

export class Turns {
	private turn: Turn | undefined;
	private readonly accepted = new Map<string, PromptResult>();
	private readonly toolIds = new ToolIds();
	/** agy's ids of the daemons it runs on after the turn that started them. */
	private readonly daemons = new Set<string>();

	constructor(private readonly deps: TurnsDeps) {}

	get busy(): boolean {
		return this.turn !== undefined;
	}

	/** A daemon agy started runs on: closing the session would stop it (agy 1.5.10). */
	get background(): boolean {
		return this.daemons.size > 0;
	}

	prompt(input: PromptInput): PromptResult {
		const known = this.accepted.get(input.clientRequestId);
		if (known !== undefined) return known;
		const result = this.promptRefusal(input) ?? this.taken(input);
		if (result.status !== "accepted") return result;
		this.accepted.set(input.clientRequestId, result);
		for (const oldest of this.accepted.keys()) {
			if (this.accepted.size <= REMEMBERED_PROMPTS) break;
			this.accepted.delete(oldest);
		}
		return result;
	}

	/** The phone's compaction (`compaction-turn.ts`). */
	compact(instructions: string | undefined): ActionResult {
		if (this.turn !== undefined) return busy(this.turn);
		const turn = compactionOf(this.deps.snapshot().usage?.contextTokens);
		this.turn = turn;
		this.deps.emit({ type: "compaction_started", trigger: "manual" });
		void this.deps.request(compactionPrompt(instructions)).then((result) => {
			if (this.turn !== turn) return;
			if (result.ok && result.result.usage !== undefined) this.deps.turnUsage(result.result.usage);
			this.endCompaction(turn, compactionOutcome(turn, result));
		});
		return ACCEPTED;
	}

	/**
	 * `session/cancel`, and every open ask answered as a stopped turn's; the turn ends when agy answers its prompts. A
	 * steer still held goes back to the person. A repeated stop sends `session/cancel` again, since a prompt has no
	 * deadline and only the person ends the wait.
	 */
	abort(): ActionResult {
		const turn = this.turn;
		if (turn === undefined) return ACCEPTED;
		turn.aborting = true;
		if (turn.kind === "run") this.handBack(turn);
		this.deps.cancel();
		this.deps.asks.cancelAll();
		if (turn.kind === "run") turn.wake?.stepEnded();
		return ACCEPTED;
	}

	/** agy ended a model step (its `usage_update`). */
	stepEnded(): void {
		if (this.turn?.kind === "run") this.turn.wake?.stepEnded();
	}

	/** No ask of agy's is open any more: the steers held for it go. */
	asksCleared(): void {
		if (this.turn?.kind === "run") this.release(this.turn);
	}

	update(update: SessionUpdate): void {
		if (update.sessionUpdate === "tool_call_update" && update.status !== undefined && update.status !== "in_progress") {
			this.daemons.delete(update.toolCallId);
		}
		const turn = this.turn ?? (isStepOutput(update) ? this.startWake() : undefined);
		if (turn === undefined) return;
		if (turn.kind === "run" && isStepOutput(update)) turn.wake?.output();
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk":
				this.chunk(turn, update);
				return;
			case "tool_call":
			case "tool_call_update":
				if (turn.kind === "run" && turn.stream.toolUpdate(update)) this.deps.asks.toolEnded(update.toolCallId);
				return;
		}
	}

	/**
	 * An ask of agy's: in the run it blocks, with the tool call it is for as agy reported it so far. One asked after the
	 * person stopped the turn means agy has not taken the stop: it is answered as the stop answered the others, and the
	 * stop is sent again.
	 */
	call(call: AgentCall): void {
		if (this.turn?.aborting === true) {
			this.deps.asks.answerStopped(call);
			this.deps.cancel();
			return;
		}
		const turn = this.turn ?? this.startWake();
		const run = turn.kind === "run" ? turn : undefined;
		run?.wake?.output();
		const runId = run?.runId;
		if (call.method === "elicitation/create") {
			const agyToolCallId = call.params.toolCallId;
			const known = agyToolCallId === undefined ? undefined : run?.stream.tool(agyToolCallId);
			const place = {
				...(runId && { runId }),
				...(agyToolCallId && { agyToolCallId }),
				...(known && { toolCallId: known.id }),
			};
			this.deps.asks.question(call, place);
			return;
		}
		const fields = call.params.toolCall;
		const known = run?.stream.tool(fields.toolCallId);
		const place = { ...(runId && { runId }), agyToolCallId: fields.toolCallId, ...(known && { toolCallId: known.id }) };
		this.deps.asks.permission(call, place, toolState(fields, known?.state));
	}

	/** The session's process is gone: the turn ends failed, its asks withdrawn, and its daemons with it. */
	lose(reason: string): void {
		this.daemons.clear();
		const turn = this.turn;
		if (turn?.kind === "run") this.endRun(turn, { outcome: lostRun(reason) });
		else if (turn?.kind === "compaction") {
			this.endCompaction(turn, { kind: "failed", message: phoneText(`${WORKER_STOPPED}: ${reason}`) });
		}
	}

	private chunk(turn: Turn, { sessionUpdate, content, messageId }: ChunkUpdate): void {
		if (content.type !== "text" || content.text === undefined) return;
		const kind = sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
		if (turn.kind === "run") turn.stream.chunk(kind, content.text, messageId);
		else if (kind === "text") compactionWrote(turn, content.text);
	}

	private promptRefusal(input: PromptInput): Rejected | undefined {
		if (input.mode === "queue") return rejected("unsupported", "Antigravity takes no queue prompts");
		if (input.attachments.some((attachment) => attachment.kind !== "image")) {
			return rejected("unsupported", "Antigravity takes images, not files");
		}
		if (input.command === undefined && input.attachments.length === 0 && input.text.trim() === "") {
			return rejected("invalid_input", "the prompt is empty");
		}
		const commands = this.deps.commands();
		if (input.command !== undefined && commands !== undefined && !commands.has(input.command)) {
			return rejected("not_found", `Antigravity has no command /${input.command}`);
		}
		return undefined;
	}

	/**
	 * A prompt starts a run when none is on, or once a run agy started itself is over: one waiting on an ask the person
	 * answers first, as agy would refuse the prompt. A steer joins a run the person started.
	 */
	private taken(input: PromptInput): PromptResult {
		const woken = this.turn?.kind === "run" && this.turn.wake !== undefined ? this.turn : undefined;
		if (woken !== undefined) {
			if (woken.aborting) return rejected("busy", "Antigravity is stopping the turn before");
			if (this.deps.asks.any) return rejected("busy", "Antigravity is waiting for an answer");
			this.endRun(woken, { outcome: { kind: "completed" } });
		}
		const turn = this.turn;
		if (turn === undefined) {
			this.startRun(input);
			return { status: "accepted", disposition: "started" };
		}
		if (turn.kind === "compaction" || input.mode !== "steer") return busy(turn);
		if (turn.aborting) return rejected("busy", "Antigravity is stopping the turn before");
		turn.held.push({ input });
		this.release(turn);
		return { status: "accepted", disposition: "steered" };
	}

	private begin(trigger: "prompt" | "system"): Run {
		const run: Run = {
			kind: "run",
			runId: crypto.randomUUID(),
			stream: new TurnStream(this.deps.emit, this.toolIds),
			aborting: false,
			inFlight: 0,
			held: [],
		};
		this.turn = run;
		this.deps.emit({ type: "run_started", runId: run.runId, trigger });
		return run;
	}

	/** agy started a step of its own, with no prompt: a run of trigger `system`, over as `wake.ts` says. */
	private startWake(): Run {
		const run = this.begin("system");
		run.wake = new Wake({
			clock: this.deps.clock,
			bounds: this.deps.wake,
			working: () => run.stream.running(),
			asking: () => this.deps.asks.any,
			over: () => {
				if (this.turn === run) this.endRun(run, { outcome: { kind: run.aborting ? "aborted" : "completed" } });
			},
		});
		return run;
	}

	private startRun(input: PromptInput): void {
		const run = this.begin("prompt");
		const steer: Steer = { input };
		this.deps.sent(this.shown(run, steer));
		this.send(run, steer);
	}

	/** The input as the person's message, its text as the transcript shows it, and the prompt agy is sent for it. */
	private shown(run: Run, steer: Steer): string {
		const { input } = steer;
		run.stream.boundary();
		const sent = typed(input);
		const text = phoneText(sent);
		const images = this.deps.prompts.take(this.deps.sessionId, input, text);
		this.deps.emit({
			type: "user_message",
			messageId: crypto.randomUUID(),
			text,
			attachments: images.refs,
			clientRequestId: input.clientRequestId,
		});
		steer.prompt = [...(sent === "" ? [] : [{ type: "text", text: sent }]), ...images.blocks];
		return text;
	}

	/** The held steers, once no ask of agy's is open. */
	private release(run: Run): void {
		if (this.turn !== run || run.aborting || this.deps.asks.any) return;
		for (const steer of run.held.splice(0)) {
			if (steer.prompt === undefined) this.shown(run, steer);
			this.send(run, steer);
		}
	}

	private send(run: Run, steer: Steer): void {
		run.inFlight += 1;
		void this.deps.request(steer.prompt ?? []).then((result) => this.answered(run, steer, result));
	}

	/**
	 * agy answered one of the run's prompts. While a later one is in flight, the run goes on in it. A steer agy refused
	 * as an ask waited is held again. Once none is in flight, steers still held carry the run on, the asks of the turn
	 * agy ended gone first; else the run ends.
	 */
	private answered(run: Run, steer: Steer, result: RpcResult<PromptAnswer>): void {
		run.inFlight -= 1;
		if (this.turn !== run) return;
		if (!result.ok && isAskWait(result.failure) && !run.aborting) {
			run.held.push(steer);
			this.release(run);
			return;
		}
		if (result.ok && result.result.usage !== undefined) this.deps.turnUsage(result.result.usage);
		if (run.inFlight > 0) return;
		if (run.held.length > 0 && !run.aborting) {
			this.deps.asks.turnEnded(run.runId);
			this.release(run);
			return;
		}
		this.endRun(run, runEnded(result, run.aborting));
	}

	/** Steers that never reached agy go back where the person types; nothing sends them again but the person. */
	private handBack(run: Run): void {
		const texts = run.held.splice(0).flatMap(({ input }) => {
			const text = phoneText(typed(input).trim());
			return text === "" ? [] : [text];
		});
		if (texts.length > 0) this.deps.emit({ type: "input_returned", texts });
	}

	/** Every block, tool and ask of the run closes before its `run_finished`. */
	private endRun(run: Run, ended: Ended): void {
		run.wake?.stop();
		this.handBack(run);
		for (const daemon of run.stream.close(ended.outcome.kind === "completed")) this.daemons.add(daemon);
		this.deps.asks.turnEnded(run.runId);
		if (ended.notice !== undefined) this.deps.emit({ type: "notice", level: "warning", text: ended.notice });
		this.turn = undefined;
		this.deps.ran();
		this.deps.emit({ type: "run_finished", runId: run.runId, outcome: ended.outcome });
	}

	private endCompaction(turn: Compaction, outcome: CompactionOutcome): void {
		this.deps.asks.turnEnded(undefined);
		this.turn = undefined;
		this.deps.ran();
		for (const event of compactionFinished(turn, outcome)) this.deps.emit(event);
	}
}

function busy(turn: Turn): Rejected {
	return turn.kind === "run"
		? rejected("busy", "Antigravity is still on the turn before")
		: rejected("busy", "Antigravity is compacting the conversation");
}

/** The prompt's text as the person typed it, a command as `/<name> <text>`, as agy is sent it. */
function typed(input: PromptInput): string {
	return input.command === undefined ? input.text : `/${input.command}${input.text === "" ? "" : ` ${input.text}`}`;
}

function isAskWait(failure: RpcFailure): boolean {
	return failure.message.includes(WAITING_ON_ASK);
}
