/**
 * One session this bridge hosts in `agy`: a worker of the live front, its presence lock held for as long as it is
 * hosted, its history (`history.ts`) and its live state. Every event is written to the history, then applied to that
 * state, whether or not a view is attached, so the snapshot the next view gets is the state those events built and the
 * transcript holds every run they finished. A host ends once: lost (its worker or the front went; its turn ends
 * failed), closed (`session/close` frees the worker), or shut down with the bridge. One agy has just loaded holds its
 * first prompt until agy has settled the load (`settle.ts`).
 */

import type { z } from "zod";
import { LiveState } from "../../../adapter-kit/live-state";
import type { LockFile } from "../../../adapter-kit/ports";
import type {
	ActionResult,
	AgentEvent,
	CatalogSink,
	CommandSummary,
	InteractionAnswer,
	NativeIds,
	PromptInput,
	PromptResult,
	SessionSink,
	SessionSnapshot,
	SessionSummary,
	TranscriptItem,
} from "../../../contract";
import {
	AnyResult,
	type AvailableCommand,
	type ConfigOption,
	isOffered,
	PromptResult as PromptAnswer,
	type SessionUpdate,
	type TurnUsage,
} from "../acp/frames";
import { type AgentCall, NO_DEADLINE, type RpcResult, type SessionRoute } from "../acp/rpc";
import type { AgyProcess } from "../agy-process";
import { commandSummaries } from "../catalog/commands";
import type { ListedSession } from "../store/list";
import type { ChosenSettings } from "../store/made";
import { AgyAsks } from "./asks";
import type { Evictable } from "./cap";
import { HostHistory } from "./history";
import { HostRow, type RowFacts } from "./host-row";
import { HostSettings } from "./host-settings";
import { isWorkerLoss } from "./outcomes";
import type { PhonePrompts } from "./phone-prompts";
import type { AgyMcpLease } from "./session-params";
import { settingsOf, snapshotOf } from "./settings";
import { LoadSettle, type Settling } from "./settle";
import { Turns } from "./turns";
import { withContext, withTurnCache } from "./usage";

export interface HostFacts extends RowFacts {
	/** Where agy runs the session. */
	readonly cwd: string | undefined;
	readonly options: readonly ConfigOption[];
	/** What agy replayed of the session as it loaded it; none for one it made. */
	readonly history: readonly TranscriptItem[];
}

export interface HostDeps {
	readonly agy: AgyProcess;
	readonly lock: LockFile;
	readonly prompts: PhonePrompts;
	readonly catalog: CatalogSink;
	readonly catalogChanged: () => void;
	readonly commandsAnnounced: (cwd: string | undefined, commands: readonly CommandSummary[]) => void;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly ran: (host: AgyHost) => void;
	readonly prompted: (host: AgyHost, text: string) => ListedSession | undefined;
	readonly viewChanged: (host: AgyHost) => void;
	readonly ended: (host: AgyHost) => void;
	readonly settle?: Settling;
	readonly mcpLease?: AgyMcpLease;
}

/** A prompt held for a load that the person stopped before it went: agy was sent nothing. */
const STOPPED_UNSENT: RpcResult<z.infer<typeof PromptAnswer>> = { ok: true, result: { stopReason: "cancelled" } };

export class AgyHost implements Evictable {
	readonly sessionId: string;
	readonly cwd: string | undefined;
	lastUsedAt: number;
	private readonly live: LiveState;
	private readonly history: HostHistory;
	private readonly row: HostRow;
	private readonly asks: AgyAsks;
	private readonly turns: Turns;
	private readonly load: LoadSettle;
	private readonly config: HostSettings;
	private commands: readonly AvailableCommand[] | undefined;
	private calls = 0;
	private done = false;
	private readonly detachRoute: () => void;

	constructor(
		private readonly deps: HostDeps,
		facts: HostFacts,
	) {
		this.sessionId = facts.listed.sessionId;
		this.cwd = facts.cwd;
		this.load = new LoadSettle(deps.settle);
		this.lastUsedAt = deps.now();
		this.live = new LiveState(snapshotOf(settingsOf(facts.options)), deps.now);
		this.history = new HostHistory(facts.history);
		this.row = new HostRow(facts, () => this.live.snapshot(), deps.catalog, deps.now);
		this.asks = new AgyAsks({
			emit: (record) => this.emit(record.event, record.native, record.at),
			stopRun: () => void this.abort(),
			now: deps.now,
		});
		this.turns = this.turnsOf();
		this.config = new HostSettings(facts.options, {
			sessionId: this.sessionId,
			emit: (event) => this.emit(event),
			snapshot: () => this.live.snapshot(),
			request: (method, params, schema) => this.request(method, params, schema),
			catalog: deps.catalog,
			catalogChanged: deps.catalogChanged,
		});
		this.detachRoute = deps.agy.acp.rpc.attach(this.sessionId, this.route());
	}

	get ended(): boolean {
		return this.done;
	}

	get process(): AgyProcess {
		return this.deps.agy;
	}

	get viewed(): boolean {
		return this.live.attached;
	}

	idle(): boolean {
		return !this.done && !this.turns.busy && !this.asks.any && this.calls === 0;
	}

	snapshot(): SessionSnapshot {
		return this.live.snapshot();
	}

	/** The session's history, oldest first, up to the run under way. */
	transcript(): readonly TranscriptItem[] {
		return this.history.finished();
	}

	/** The model, thinking level and modes the session runs with now. */
	settings(): ChosenSettings {
		const { modelId, thinking, modes } = this.live.snapshot();
		return { ...(modelId !== undefined && { modelId }), ...(thinking !== undefined && { thinking }), modes };
	}

	/** Events reach `sink` from now on, and the session's row is announced. */
	attach(sink: SessionSink): void {
		this.live.attach(sink);
		this.row.announceFromNow();
		this.deps.viewChanged(this);
	}

	detach(sink: SessionSink): void {
		this.live.detach(sink);
		this.deps.viewChanged(this);
	}

	summary(): SessionSummary {
		return this.row.summary();
	}

	commandList(): CommandSummary[] | undefined {
		return this.commands === undefined ? undefined : commandSummaries(this.commands);
	}

	prompt(input: PromptInput): PromptResult {
		this.lastUsedAt = this.deps.now();
		return this.turns.prompt(input);
	}

	compact(instructions: string | undefined): ActionResult {
		this.lastUsedAt = this.deps.now();
		return this.turns.compact(instructions);
	}

	abort(): ActionResult {
		return this.turns.abort();
	}

	answer(answer: InteractionAnswer): ActionResult {
		this.lastUsedAt = this.deps.now();
		return this.asks.answer(answer);
	}

	setModel(modelId: string): Promise<ActionResult> {
		return this.config.setModel(modelId);
	}

	setThinking(value: string): Promise<ActionResult> {
		return this.config.setThinking(value);
	}

	setMode(axis: string, value: string): Promise<ActionResult> {
		return this.config.setMode(axis, value);
	}

	/** `work` on the session's process, the host busy until it ends, so nothing closes it meanwhile. */
	async busyWith<T>(work: (agy: AgyProcess) => Promise<T>): Promise<T> {
		this.calls += 1;
		try {
			return await work(this.deps.agy);
		} finally {
			this.calls -= 1;
		}
	}

	/** The asks agy raised as it loaded the session: open in it as any other. */
	asked(calls: readonly AgentCall[]): void {
		for (const call of calls) this.turns.call(call);
	}

	/** What a load replays of the session beyond its history: its context fill, commands and title. */
	replayed(update: SessionUpdate): void {
		this.update(update);
	}

	/** The worker or the front went: the turn ends failed, the asks are withdrawn, and the lock is let go. */
	lose(reason: string): void {
		if (this.done) return;
		this.done = true;
		this.load.end();
		this.turns.lose(reason);
		this.asks.withdrawAll();
		this.release();
	}

	/** `session/close`, which ends the session's worker; only an idle host is closed. */
	async close(): Promise<void> {
		if (this.done) return;
		this.done = true;
		this.load.end();
		if (isOffered(this.deps.agy.agent.agentCapabilities?.sessionCapabilities?.close)) {
			await this.deps.agy.acp.rpc.request("session/close", { sessionId: this.sessionId }, AnyResult);
		}
		this.release();
	}

	/** The bridge is shutting down: nothing answers any more, and the front's stop ends the worker. */
	shutDown(): void {
		if (this.done) return;
		this.done = true;
		this.load.end();
		this.asks.expireAll();
		this.detachRoute();
		this.deps.mcpLease?.release();
		this.deps.ended(this);
	}

	releaseLock(): void {
		this.deps.lock.release();
	}

	private release(): void {
		this.detachRoute();
		this.deps.mcpLease?.release();
		this.deps.lock.release();
		this.deps.ended(this);
	}

	private turnsOf(): Turns {
		const { sessionId } = this;
		return new Turns({
			sessionId,
			asks: this.asks,
			prompts: this.deps.prompts,
			emit: (event) => this.emit(event),
			snapshot: () => this.live.snapshot(),
			request: (prompt) =>
				this.load.send(
					() => this.request("session/prompt", { sessionId, prompt }, PromptAnswer, NO_DEADLINE),
					STOPPED_UNSENT,
				),
			cancel: () => {
				if (!this.load.stop()) this.deps.agy.acp.rpc.notify("session/cancel", { sessionId });
			},
			commands: () => (this.commands === undefined ? undefined : new Set(this.commands.map((command) => command.name))),
			turnUsage: (usage) => this.turnUsage(usage),
			ran: () => {
				this.row.ran();
				this.deps.ran(this);
			},
			sent: (text) => {
				const listed = this.deps.prompted(this, text);
				if (listed !== undefined) this.row.relisted(listed);
			},
		});
	}

	private route(): SessionRoute {
		return {
			update: (update) => this.update(update),
			call: (call) => {
				this.lastUsedAt = this.deps.now();
				this.turns.call(call);
			},
			fault: (message) => this.deps.log(`session ${this.sessionId}: ${message}`),
		};
	}

	private update(update: SessionUpdate): void {
		if (this.load.own(update)) return;
		switch (update.sessionUpdate) {
			case "usage_update":
				this.contextReported(update.used, update.size);
				return;
			case "session_info_update":
				this.row.titled(update.title);
				return;
			case "available_commands_update":
				this.commandsAnnounced(update.availableCommands);
				return;
			case "config_option_update":
				this.config.reported(update.configOptions);
				return;
			case "current_mode_update":
				this.config.modeReported(update.currentModeId);
				return;
			case "user_message_chunk":
				return;
			default:
				this.turns.update(update);
		}
	}

	/** Every request of the session's, so a worker that went is seen whichever request meets it first. */
	private async request<T>(method: string, params: unknown, schema: z.ZodType<T>, deadline?: number) {
		this.lastUsedAt = this.deps.now();
		this.calls += 1;
		const result: RpcResult<T> = await this.deps.agy.acp.rpc.request(method, params, schema, deadline);
		this.calls -= 1;
		if (!result.ok && (isWorkerLoss(result.failure) || !this.deps.agy.acp.running)) this.lose(result.failure.message);
		return result;
	}

	/** agy announces the commands again after every turn: only a list that changed is news to the phones. */
	private commandsAnnounced(commands: readonly AvailableCommand[]): void {
		const changed = this.commands === undefined || JSON.stringify(this.commands) !== JSON.stringify(commands);
		this.commands = commands;
		this.deps.commandsAnnounced(this.cwd, commandSummaries(commands));
		if (changed) this.deps.catalog.emit({ type: "catalog_invalidated", scope: "commands" });
	}

	private contextReported(used: number, size: number): void {
		const before = this.live.snapshot().usage;
		const next = withContext(before, used, size);
		if (next !== before && next !== undefined) this.emit({ type: "usage_updated", usage: next });
	}

	private turnUsage(usage: TurnUsage): void {
		const snapshot = this.live.snapshot();
		const next = withTurnCache(snapshot.usage, usage, this.deps.now());
		if (next !== snapshot.usage && next !== undefined) this.emit({ type: "usage_updated", usage: next });
	}

	private emit(event: AgentEvent, native?: NativeIds, at = this.deps.now()): void {
		this.history.record(this.live.snapshot(), { at, event });
		this.live.emit(event, native, at);
		this.row.touched();
	}
}
