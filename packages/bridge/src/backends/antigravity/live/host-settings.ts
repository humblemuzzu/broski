/**
 * A hosted session's config options as agy last reported them (`session/new`, `session/load`, each
 * `session/set_config_option` answer, `config_option_update`, and the mode agy changes itself, `current_mode_update`),
 * and the person's choice of one, sent as `session/set_config_option`.
 */

import type { z } from "zod";
import { ACCEPTED, rejected } from "../../../adapter-kit/rejections";
import {
	type ActionResult,
	type AgentEvent,
	type CatalogSink,
	MAX_NAME_CHARS,
	type SessionSnapshot,
} from "../../../contract";
import { type ConfigOption, SetConfigOptionResult } from "../acp/frames";
import type { RpcResult } from "../acp/rpc";
import { MODE_AXIS_ID } from "../catalog/modes";
import {
	type Choice,
	chosenAgain,
	modeChoice,
	modelChoice,
	offeredKey,
	settingEvents,
	settingsOf,
	thinkingChoice,
	withCurrentValue,
} from "./settings";

export interface HostSettingsDeps {
	readonly sessionId: string;
	readonly emit: (event: AgentEvent) => void;
	readonly snapshot: () => SessionSnapshot;
	readonly request: <T>(method: string, params: unknown, schema: z.ZodType<T>) => Promise<RpcResult<T>>;
	readonly catalog: CatalogSink;
	/** agy offers other models or modes than the catalog holds. */
	readonly catalogChanged: () => void;
}

export class HostSettings {
	constructor(
		private options: readonly ConfigOption[],
		private readonly deps: HostSettingsDeps,
	) {}

	setModel(modelId: string): Promise<ActionResult> {
		return this.choose(modelChoice(this.options, modelId));
	}

	setThinking(value: string): Promise<ActionResult> {
		return this.choose(thinkingChoice(this.options, value));
	}

	setMode(axis: string, value: string): Promise<ActionResult> {
		return this.choose(modeChoice(this.options, axis, value));
	}

	reported(options: readonly ConfigOption[]): void {
		const before = this.options;
		this.options = options;
		for (const event of settingEvents(this.deps.snapshot(), settingsOf(options))) this.deps.emit(event);
		const sameModel = settingsOf(before).modelId === settingsOf(options).modelId;
		const models =
			offeredKey(before, "model") !== offeredKey(options, "model") ||
			(sameModel && offeredKey(before, "thought_level") !== offeredKey(options, "thought_level"));
		const modes = offeredKey(before, MODE_AXIS_ID) !== offeredKey(options, MODE_AXIS_ID);
		if (models || modes) this.deps.catalogChanged();
		if (models) this.deps.catalog.emit({ type: "catalog_invalidated", scope: "models" });
		if (modes) this.deps.catalog.emit({ type: "catalog_invalidated", scope: "modes" });
	}

	/** ACP lets the agent change its own mode (session-modes, "From the Agent"): a later choice of the old one is sent. */
	modeReported(value: string): void {
		if (value === "" || value.length > MAX_NAME_CHARS) return;
		this.options = withCurrentValue(this.options, MODE_AXIS_ID, value);
		const current = this.deps.snapshot().modes.find((setting) => setting.axis === MODE_AXIS_ID)?.value;
		if (value !== current) this.deps.emit({ type: "mode_changed", axis: MODE_AXIS_ID, value });
	}

	/** One `session/set_config_option`; its answer holds every option as it now is. */
	private async choose(choice: Choice | ActionResult): Promise<ActionResult> {
		if ("status" in choice) return choice;
		if (this.options.some((option) => option.id === choice.configId && option.currentValue === choice.value)) {
			this.deps.emit(chosenAgain(this.deps.snapshot(), this.options, choice));
			return ACCEPTED;
		}
		const params = { sessionId: this.deps.sessionId, ...choice };
		const set = await this.deps.request("session/set_config_option", params, SetConfigOptionResult);
		if (!set.ok) return rejected("backend_error", `Antigravity did not take the setting: ${set.failure.message}`);
		this.reported(set.result.configOptions);
		return ACCEPTED;
	}
}
