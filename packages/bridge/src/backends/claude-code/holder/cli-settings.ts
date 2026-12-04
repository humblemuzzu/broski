/**
 * What the CLI a holder runs is set to: what it was launched with, then what it reports (`system/init`,
 * `system/status`) and what it said yes to (`set_permission_mode`, `set_model`, `apply_flag_settings` a bridge sent).
 * A bridge that takes the holder over at rest replays no frame that says it, and launches nothing that would.
 */

import { z } from "zod";
import { HeldSettings } from "./records";

const Init = z.object({ subtype: z.literal("init"), permissionMode: z.string(), model: z.string() });
const Status = z.object({ subtype: z.literal("status"), permissionMode: z.string() });

const Asked = z.object({
	request_id: z.string(),
	request: z.discriminatedUnion("subtype", [
		z.object({ subtype: z.literal("set_permission_mode"), mode: z.string() }),
		z.object({ subtype: z.literal("set_model"), model: z.string().nullish() }),
		z.object({ subtype: z.literal("apply_flag_settings"), settings: z.object({ effortLevel: z.string().nullish() }) }),
	]),
});

const Answered = z.object({
	response: z.object({
		subtype: z.string(),
		request_id: z.string(),
		response: z.object({ mode: z.string().optional() }).optional(),
	}),
});

type Request = z.infer<typeof Asked>["request"];

/** `set_model` with no model resets the session to its default model (`sdk.d.ts` `SDKControlSetModelRequest`). */
const DEFAULT_MODEL = "default";

export class CliSettings {
	private current: HeldSettings;
	private readonly asked = new Map<string, Request>();

	constructor(launched: HeldSettings) {
		this.current = launched;
	}

	get settings(): HeldSettings {
		return this.current;
	}

	/** A `system` frame the CLI wrote. */
	reported(frame: Readonly<Record<string, unknown>>): void {
		const init = Init.safeParse(frame);
		if (init.success) this.set({ permissionMode: init.data.permissionMode, model: init.data.model });
		const status = Status.safeParse(frame);
		if (status.success) this.set({ permissionMode: status.data.permissionMode });
	}

	/** A `control_request` a bridge sent the CLI. */
	sent(frame: Readonly<Record<string, unknown>>): void {
		const asked = Asked.safeParse(frame);
		if (asked.success) this.asked.set(asked.data.request_id, asked.data.request);
	}

	/** A `control_response` the CLI wrote: a change it took applies, one it refused does not. */
	answered(frame: Readonly<Record<string, unknown>>): void {
		const answered = Answered.safeParse(frame);
		if (!answered.success) return;
		const { subtype, request_id, response } = answered.data.response;
		const request = this.asked.get(request_id);
		this.asked.delete(request_id);
		if (request === undefined || subtype !== "success") return;
		if (request.subtype === "set_permission_mode") this.set({ permissionMode: response?.mode ?? request.mode });
		else if (request.subtype === "set_model") this.set({ model: request.model ?? DEFAULT_MODEL });
		else this.set({ effort: request.settings.effortLevel ?? undefined });
	}

	/** A value past the hello's bounds is not taken, so the hello always reads. */
	private set(change: HeldSettings): void {
		const next = HeldSettings.safeParse({ ...this.current, ...change });
		if (next.success) this.current = next.data;
	}
}
