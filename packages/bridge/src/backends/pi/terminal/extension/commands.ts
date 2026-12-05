// What the phone asks of this terminal's session, done through the terminal's own `pi`: a prompt, a stop, an answer to
// a dialog, the model, the thinking level, a compaction.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RemoteDialogs } from "./dialogs";
import type { PhoneRun } from "./phone-run";
import { type Frame, read } from "./projection";
import { phonePromptMatch } from "./prompt-expansion";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const NO_CREDENTIALS = "No API key for ";

export class Commands {
	private compacting = false;
	private onCompactStart: (() => void) | undefined;

	/** `running`: a run is under way as the link tracked it from Pi's events. */
	constructor(
		private readonly pi: ExtensionAPI,
		private readonly dialogs: RemoteDialogs,
		private readonly running: () => boolean,
		private readonly phoneRun: PhoneRun,
	) {}

	compactionStarted(): void {
		this.compacting = true;
		const notify = this.onCompactStart;
		this.onCompactStart = undefined;
		notify?.();
	}

	compactionEnded(): void {
		this.compacting = false;
	}

	reset(): void {
		this.compacting = false;
		this.onCompactStart = undefined;
	}

	async run(ctx: ExtensionContext | undefined, command: unknown): Promise<Frame> {
		if (!ctx) return { ok: false, code: "backend_error", message: "The terminal's session has ended." };
		try {
			switch (read(command, "kind")) {
				case "answer":
					return this.answer(command);
				case "abort":
					return this.abort(ctx);
				case "prompt":
					return this.prompt(ctx, command);
				case "set_model":
					return await this.setModel(ctx, command);
				case "set_thinking":
					return this.setThinking(ctx, command);
				case "compact":
					return await this.compact(ctx, command);
				default:
					return { ok: false, code: "unsupported", message: "This terminal does not support that command." };
			}
		} catch (error) {
			return { ok: false, code: "backend_error", message: `The terminal refused it: ${String(error)}` };
		}
	}

	private async setModel(ctx: ExtensionContext, command: unknown): Promise<Frame> {
		const provider = String(read(command, "provider") ?? "");
		const id = String(read(command, "id") ?? "");
		const model = ctx.modelRegistry.find(provider, id);
		if (!model) return { ok: false, code: "not_found", message: `The terminal has no model ${provider}/${id}.` };
		try {
			const ok = await this.pi.setModel(model);
			if (!ok) return { ok: false, code: "auth", message: `${NO_CREDENTIALS}${provider}/${id}` };
			return { ok: true, disposition: "applied" };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return { ok: false, code: message.startsWith(NO_CREDENTIALS) ? "auth" : "backend_error", message };
		}
	}

	private setThinking(ctx: ExtensionContext, command: unknown): Frame {
		if (!ctx.model) return { ok: false, code: "no_model", message: "The terminal has no model selected." };
		const level = String(read(command, "level") ?? "");
		if (!THINKING_LEVELS.has(level)) {
			return { ok: false, code: "invalid_input", message: `Unknown thinking level ${level}.` };
		}
		this.pi.setThinkingLevel(level as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
		return { ok: true, disposition: "applied" };
	}

	private compact(ctx: ExtensionContext, command: unknown): Promise<Frame> {
		if (!ctx.model) {
			return Promise.resolve({ ok: false, code: "no_model", message: "The terminal has no model selected." });
		}
		if (!ctx.isIdle() || this.compacting) {
			return Promise.resolve({
				ok: false,
				code: "busy",
				message: "Compaction needs a session with no run under way.",
			});
		}
		const raw = read(command, "instructions");
		const customInstructions = typeof raw === "string" && raw.length > 0 ? raw : undefined;
		return new Promise<Frame>((resolve) => {
			let settled = false;
			const finish = (answer: Frame) => {
				if (settled) return;
				settled = true;
				if (this.onCompactStart === started) this.onCompactStart = undefined;
				resolve(answer);
			};
			const started = () => finish({ ok: true, disposition: "compacted" });
			this.onCompactStart = started;
			try {
				ctx.compact({
					...(customInstructions !== undefined && { customInstructions }),
					onComplete: () => finish({ ok: true, disposition: "compacted" }),
					onError: (error) => finish({ ok: false, code: "backend_error", message: error.message }),
				});
			} catch (error) {
				finish({ ok: false, code: "backend_error", message: error instanceof Error ? error.message : String(error) });
			}
		});
	}

	private answer(command: unknown): Frame {
		const answered = this.dialogs.answer(String(read(command, "id")), read(command, "reply"));
		return answered
			? { ok: true, disposition: "answered" }
			: { ok: false, code: "invalid_input", message: "That question was answered in the terminal." };
	}

	private abort(ctx: ExtensionContext): Frame {
		if (!ctx.isIdle()) ctx.abort();
		return { ok: true, disposition: "stopped" };
	}

	private prompt(ctx: ExtensionContext, command: unknown): Frame {
		const model = ctx.model;
		if (!model) return { ok: false, code: "no_model", message: "The terminal has no model selected." };
		const images = read(command, "images");
		if (Array.isArray(images) && images.length > 0 && !model.input.includes("image")) {
			return { ok: false, code: "invalid_input", message: `${model.id} takes no images.` };
		}
		const idle = ctx.isIdle();
		if (!idle && !this.running())
			return { ok: false, code: "busy", message: "The terminal is compacting its context." };
		const mode = read(command, "mode");
		if (!idle && mode === "start") return { ok: false, code: "busy", message: "A run is under way in the terminal." };
		const text = String(read(command, "text") ?? "");
		const content =
			Array.isArray(images) && images.length > 0
				? [
						{ type: "text" as const, text },
						...images.map((image) => ({
							type: "image" as const,
							data: String(read(image, "data")),
							mimeType: String(read(image, "mimeType")),
						})),
					]
				: text;
		const deliverAs = mode === "steer" ? "steer" : "followUp";
		const expand = read(command, "expand") === true;
		const handled = expand && this.runsCommand(text);
		const clientRequestId = read(command, "clientRequestId");
		if (idle && expand && !handled && typeof clientRequestId === "string") {
			this.phoneRun.sent(clientRequestId, text, phonePromptMatch(this.pi, text));
		}
		this.pi.sendUserMessage(content, { deliverAs, expandPromptTemplates: expand });
		if (handled) return { ok: true, disposition: "handled" };
		return { ok: true, disposition: idle ? "started" : mode === "steer" ? "steered" : "queued" };
	}

	/**
	 * Pi runs text that names an extension command as that command, at once and with no user message, by the name
	 * `getCommands` lists it under (pi-coding-agent 1.8.0 `dist/core/agent-session.js:1727-1733, 1821-1828, 2879-2885`).
	 */
	private runsCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const space = text.indexOf(" ");
		const name = space === -1 ? text.slice(1) : text.slice(1, space);
		return this.pi.getCommands().some((command) => command.source === "extension" && command.name === name);
	}
}
