/**
 * `session/load`, on the live front of a session the bridge is about to host or on a short job that reads its history:
 * agy replays the session as `session/update`s before it answers, so all of it has arrived by then. A short job refuses
 * any ask agy raises meanwhile, as nobody would see it; a load for a host keeps them for the host, since agy sends a
 * session's open asks again as a client attaches to it.
 */

import type { z } from "zod";
import { LoadSessionResult, type SessionUpdate } from "../acp/frames";
import {
	type AgentCall,
	INTERNAL_ERROR,
	type JsonRpc,
	REQUEST_DEADLINE_MS,
	type RpcResult,
	type SessionRoute,
} from "../acp/rpc";
import { jobRoute } from "../jobs";
import { ReplayItems } from "../store/transcript-items";
import type { AgyMcpServer } from "./session-params";

/** What a load replays besides history that the live session keeps: its context fill, commands and title. */
const SESSION_FACTS = new Set(["usage_update", "available_commands_update", "session_info_update"]);

export interface LoadParams {
	readonly sessionId: string;
	readonly cwd: string;
	readonly mcpServers: readonly AgyMcpServer[];
	readonly _meta?: Readonly<Record<string, unknown>>;
}

export type LoadAnswer = z.infer<typeof LoadSessionResult>;

export interface Loaded {
	readonly loaded: RpcResult<LoadAnswer>;
	/** The replay's facts, for a host. */
	readonly facts: readonly SessionUpdate[];
	/** The replay's history. */
	readonly history: ReplayItems;
	/** The asks agy raised as it loaded the session, kept for a host. */
	readonly asked: readonly AgentCall[];
}

export interface HostLoad {
	/** agy answered after the load's deadline. */
	readonly late: (answer: LoadAnswer) => void;
}

/** The asks a load kept for a host that will not be: refused, as a short job refuses them. */
export function refuseAsks(asked: readonly AgentCall[]): void {
	for (const call of asked)
		call.answer.error(INTERNAL_ERROR, `${call.method} reached a session the bridge did not host`);
}

/** A load for a host when `forHost` is given; a short job's read otherwise. */
export async function loadSession(rpc: JsonRpc, params: LoadParams, forHost?: HostLoad): Promise<Loaded> {
	const facts: SessionUpdate[] = [];
	const history = new ReplayItems();
	const asked: AgentCall[] = [];
	const refusing = jobRoute(
		(update) => {
			if (SESSION_FACTS.has(update.sessionUpdate)) facts.push(update);
			else history.add(update);
		},
		() => history.fault(),
	);
	const route: SessionRoute = forHost === undefined ? refusing : { ...refusing, call: (call) => asked.push(call) };
	const detach = rpc.attach(params.sessionId, route);
	const loaded = await rpc.request("session/load", params, LoadSessionResult, REQUEST_DEADLINE_MS, forHost?.late);
	detach();
	return { loaded, facts, history, asked };
}
