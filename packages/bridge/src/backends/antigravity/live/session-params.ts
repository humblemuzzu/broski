import { isRejected, rejected } from "../../../adapter-kit/rejections";
import type { NewSessionOptions, Rejected } from "../../../contract";
import { AnyResult, AUTH_REQUIRED, type InitializeResult, isOffered, supportsSystemPromptAppend } from "../acp/frames";
import type { RpcFailure } from "../acp/rpc";
import type { AgyProcess } from "../agy-process";
import { canonicalPath } from "../store/list";
import type { MadeSessions } from "../store/made";
import type { AgySessions } from "../store/sessions";
import { type AgyFront, isStaleBinaryError } from "./front";
import type { AgyHost, HostFacts } from "./host";

export interface AgyMcpServer {
	readonly name: string;
	readonly url: string;
	readonly token: string;
}

export interface AgyMcpLease {
	readonly server: AgyMcpServer;
	rebind(sessionId: string): void;
	release(): void;
}

export type AgyMcpServers = (sessionId: string) => AgyMcpLease | undefined;

export interface AcpHttpMcpServer {
	readonly type: "http";
	readonly name: string;
	readonly url: string;
	readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export function acpMcpServers(lease: AgyMcpLease | undefined): readonly AcpHttpMcpServer[] {
	if (lease === undefined) return [];
	return [
		{
			type: "http",
			name: lease.server.name,
			url: lease.server.url,
			headers: [{ name: "Authorization", value: `Bearer ${lease.server.token}` }],
		},
	];
}

export function sessionMeta(
	agent: InitializeResult,
	appendSystemPrompt: string | undefined,
): { readonly _meta?: { readonly antigravity: { readonly systemPrompt: { readonly append: string } } } } {
	if (appendSystemPrompt === undefined || appendSystemPrompt === "" || !supportsSystemPromptAppend(agent)) return {};
	return { _meta: { antigravity: { systemPrompt: { append: appendSystemPrompt } } } };
}

export function sessionOpenParams(
	agent: InitializeResult,
	cwd: string,
	mcpLease: AgyMcpLease | undefined,
	appendSystemPrompt: string | undefined,
) {
	return { cwd, mcpServers: acpMcpServers(mcpLease), ...sessionMeta(agent, appendSystemPrompt) };
}

export async function chosenSettings(host: AgyHost, options: NewSessionOptions): Promise<Rejected | undefined> {
	const { modelId, thinking, modes = [] } = options;
	const choices = [
		...(modelId === undefined ? [] : [() => host.setModel(modelId)]),
		...(thinking === undefined ? [] : [() => host.setThinking(thinking)]),
		...modes.map((setting) => () => host.setMode(setting.axis, setting.value)),
	];
	for (const choose of choices) {
		const chosen = await choose();
		if (isRejected(chosen)) return chosen;
	}
	return undefined;
}

export function refusalOf(what: string, failure: RpcFailure): Rejected {
	return rejected(failure.code === AUTH_REQUIRED ? "auth" : "backend_error", `Antigravity ${what}: ${failure.message}`);
}

/** Runs `call` on the live front, recycling it once when idle if an `agy` auto-update left it wedged (`#2121`). */
export async function callOnFront<T>(
	front: AgyFront,
	canRecycle: () => boolean,
	call: (process: AgyProcess) => Promise<T>,
	rpcOf: (value: T) => { readonly ok: boolean; readonly failure?: RpcFailure },
): Promise<{ readonly front: AgyProcess; readonly result: T } | Rejected> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const connected = await front.connection(canRecycle());
		if (!connected.ok) return rejected("backend_error", `Antigravity could not start: ${connected.failure.message}`);
		const result = await call(connected.result);
		const status = rpcOf(result);
		if (
			attempt === 0 &&
			canRecycle() &&
			!status.ok &&
			status.failure !== undefined &&
			isStaleBinaryError(status.failure.message)
		) {
			await front.recycle(connected.result);
			continue;
		}
		return { front: connected.result, result };
	}
	return rejected("backend_error", "Antigravity could not start");
}

export async function closeIfOffered(process: AgyProcess, sessionId: string): Promise<void> {
	if (isOffered(process.agent.agentCapabilities?.sessionCapabilities?.close)) {
		await process.acp.rpc.request("session/close", { sessionId }, AnyResult);
	}
}

export type LocatedSession = Omit<HostFacts, "options" | "history">;

export async function locateSession(
	sessions: AgySessions,
	made: MadeSessions,
	voidDir: string,
	sessionId: string,
): Promise<LocatedSession | Rejected> {
	const found = await sessions.locate(sessionId);
	if (!found.ok) return rejected("backend_error", `Antigravity could not list its sessions: ${found.failure.message}`);
	const listed = found.result;
	if (listed === undefined) return rejected("not_found", `no Antigravity session ${sessionId}`);
	const parent = listed.parent ?? made.parent(sessionId);
	const savedCwd = made.get(sessionId)?.options.cwd;
	const isVoid = savedCwd !== undefined && canonicalPath(savedCwd) === canonicalPath(voidDir);
	return {
		listed: parent === undefined ? listed : { ...listed, parent },
		origin: made.origin(sessionId),
		cwd: listed.cwd ?? (isVoid ? undefined : savedCwd),
	};
}
