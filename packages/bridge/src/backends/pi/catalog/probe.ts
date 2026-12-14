/**
 * What a new session in a directory would offer, asked of a `pi --mode rpc --no-session` started there for the purpose
 * and stopped at once: the models it can run (`get_available_models`), the model and thinking level it starts on
 * (`get_state`), and its commands (`get_commands`). RPC has no listing without a session (pi-coding-agent 1.10.0
 * `docs/rpc.md:12-18`). The probe is nobody's session, and Pi reads no answer before its extensions have started
 * (`dist/modes/rpc/rpc-mode.js:306, 661-670`): a dialog an extension raises while it starts fails the probe at once, as
 * it fails a hosted session's start (`live/session-host.ts`), instead of holding it to its deadline.
 */

import { withoutTerminalEscapes } from "../../../adapter-kit/phone-text";
import { phoneName, phoneText } from "../phone-text";
import { childEnv, type PiInstall } from "../pi-install";
import { PiProcess } from "../rpc/child";
import { type Delivery, RpcClient } from "../rpc/client";
import { CommandsReply, ModelsReply, type PiCommand, type PiModel, StateReply, selectedModel } from "../rpc/replies";

export interface Catalog {
	readonly models: readonly PiModel[];
	/** The model a new session here starts on, when there is one. */
	readonly model?: PiModel;
	/** The level it starts at. */
	readonly thinking: string;
	readonly commands: readonly PiCommand[];
	/** Why Pi left out the models of `models.json`, in its words (1.7.0+), when it could not read the file. */
	readonly modelsError?: string;
}

export type CatalogRead = Catalog | { readonly failure: string };

const PROBE_DEADLINE_MS = 20_000;

const STOPPED: CatalogRead = { failure: "the backend stopped" };

/** `stopping` ends the probe at once, its `pi` stopped before the read settles: the backend is going away. */
export async function probeCatalog(install: PiInstall, cwd: string, stopping: AbortSignal): Promise<CatalogRead> {
	if (!install.cli.found) return { failure: install.cli.reason };
	if (stopping.aborted) return STOPPED;
	const launch = { cliPath: install.cli.path, args: ["--no-session"], cwd, env: childEnv(install) };
	const asked = Promise.withResolvers<CatalogRead>();
	const client = new RpcClient(
		(sink) => new PiProcess(launch, sink),
		(delivery) => {
			const failure = dialogFailure(delivery);
			if (failure !== undefined) asked.resolve({ failure });
		},
	);
	const stop = () => asked.resolve(STOPPED);
	stopping.addEventListener("abort", stop, { once: true });
	let catalog: CatalogRead;
	try {
		catalog = await Promise.race([read(client), asked.promise]);
	} finally {
		stopping.removeEventListener("abort", stop);
		await client.stop();
	}
	const end = await client.ended;
	const modelsError = end.kind === "exit" ? modelsJsonError(end.stderr) : undefined;
	return "failure" in catalog || modelsError === undefined ? catalog : { ...catalog, modelsError };
}

const MODELS_JSON_WARNING = "Warning: models.json error: ";

/**
 * The lines Pi's message goes on with (pi-coding-agent 1.10.0 `dist/core/model-config.js:135-149`,
 * `dist/core/model-runtime.js:339-350`): a schema error's indented lines, blank lines, its `File:`, and each provider's
 * and the availability refresh's error. What follows is no longer it: another diagnostic, prefixed `Warning: ` or
 * `Error: `, or unprefixed for an info one (`dist/modes/diagnostics-stderr.js:6-8`), or what an extension printed.
 */
const CONTINUES = /^(?:$|\s|File: |Provider "|Availability refresh: )/;

/**
 * Pi warns of a `models.json` it cannot read on stderr, over several lines, and goes on without the file's models
 * (`dist/core/agent-session-services.js:114-117`).
 */
function modelsJsonError(stderr: string): string | undefined {
	const lines = withoutTerminalEscapes(stderr).split("\n");
	const start = lines.findIndex((line) => line.startsWith(MODELS_JSON_WARNING));
	if (start < 0) return undefined;
	const next = lines.findIndex((line, at) => at > start && !CONTINUES.test(line));
	const warning = lines.slice(start, next < 0 ? undefined : next).join("\n");
	return phoneText(warning.slice("Warning: ".length).trim());
}

/** Notices and status lines ask nothing; any other request is a dialog nobody can answer. */
function dialogFailure(delivery: Delivery): string | undefined {
	if (delivery.kind !== "ui") return undefined;
	const { request } = delivery;
	if (request.method === "notify" || request.method === "setStatus") return undefined;
	return `an extension asked "${phoneName(request.title)}" while Pi started, and Pi takes no answer until it has started`;
}

async function read(client: RpcClient): Promise<CatalogRead> {
	const options = { deadlineMs: PROBE_DEADLINE_MS, ordered: false };
	const [state, models, commands] = await Promise.all([
		client.request({ type: "get_state" }, StateReply, options),
		client.request({ type: "get_available_models" }, ModelsReply, options),
		client.request({ type: "get_commands" }, CommandsReply, options),
	]);
	if (!state.ok) return { failure: state.error };
	if (!models.ok) return { failure: models.error };
	if (!commands.ok) return { failure: commands.error };
	const model = selectedModel(state.data);
	return {
		models: models.data.models,
		...(model !== undefined && { model }),
		thinking: state.data.thinkingLevel,
		commands: commands.data.commands,
	};
}
