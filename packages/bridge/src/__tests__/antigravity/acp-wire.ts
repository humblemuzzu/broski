/** The ACP client's JSON-RPC layer as the ACP tests drive it: what it writes, its faults, and a session's records. */

import type { z } from "zod";
import type { SessionUpdate } from "../../backends/antigravity/acp/frames";
import { type AgentCall, JsonRpc } from "../../backends/antigravity/acp/rpc";

/** Long enough for an answer the layer reads, short enough that one it cannot read fails the test, not the run. */
const DEADLINE_MS = 500;

export function wire() {
	const faults: string[] = [];
	const sent: Array<{ readonly id?: number | string; readonly [key: string]: unknown }> = [];
	const rpc = new JsonRpc(
		"agy",
		(record) => sent.push(JSON.parse(record)),
		(message) => faults.push(message),
	);
	const updates: SessionUpdate[] = [];
	const calls: AgentCall[] = [];
	const writes = (record: object) => rpc.receive({ kind: "line", text: JSON.stringify(record) });
	const ask = <T>(method: string, schema: z.ZodType<T>, reply: object) => {
		const answer = rpc.request(method, {}, schema, DEADLINE_MS);
		writes({ ...reply, id: sent.at(-1)?.id });
		return answer;
	};
	const route = (sessionId: string) =>
		rpc.attach(sessionId, {
			update: (update) => updates.push(update),
			call: (call) => calls.push(call),
			fault: () => undefined,
		});
	return { rpc, faults, sent, updates, calls, writes, ask, route };
}
