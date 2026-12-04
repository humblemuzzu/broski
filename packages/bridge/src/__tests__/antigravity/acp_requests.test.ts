/**
 * The ACP client's JSON-RPC layer on agent requests scoped by the client's own requests, and on requests of its own
 * past their deadline, with the records ACP's documentation shows (agentclientprotocol.com/protocol/v1: elicitation,
 * session-setup, cancellation). None of these is a record agy wrote.
 */

import { describe, expect, test } from "bun:test";
import { AnyResult, ListSessionsResult, NewSessionResult, PromptResult } from "../../backends/antigravity/acp/frames";
import { wire } from "./acp-wire";

describe("an elicitation scoped to a request", () => {
	test("belongs to the session of the client's request it names; one naming none, or of a mode not offered, is refused", async () => {
		const { rpc, sent, writes, calls, route } = wire();
		route("sess_abc123def456");
		void rpc.request("session/prompt", { sessionId: "sess_abc123def456", prompt: [] }, PromptResult);
		const prompt = sent.at(-1)?.id;
		// protocol/v1/elicitation, "Form mode", scoped by `requestId` as "Creating an elicitation" allows
		const form = {
			mode: "form",
			message: "How would you like me to approach this refactoring?",
			requestedSchema: { type: "object", properties: { strategy: { type: "string" } }, required: ["strategy"] },
		};
		writes({ jsonrpc: "2.0", id: 43, method: "elicitation/create", params: { requestId: prompt, ...form } });
		expect(calls.map((call) => [call.method, call.params.sessionId])).toEqual([
			["elicitation/create", "sess_abc123def456"],
		]);
		writes({ jsonrpc: "2.0", id: 45, method: "elicitation/create", params: { requestId: 999, ...form } });
		// protocol/v1/elicitation, "URL mode"
		writes({
			jsonrpc: "2.0",
			id: 44,
			method: "elicitation/create",
			params: {
				requestId: 12,
				mode: "url",
				elicitationId: "github-oauth-001",
				url: "https://agent.example.com/connect?elicitationId=github-oauth-001",
				message: "Please authorize access to your repositories.",
			},
		});
		expect(calls).toHaveLength(1);
		expect(sent.slice(-2)).toMatchObject([
			{ id: 45, error: { code: -32602 } },
			{ id: 44, error: { code: -32602 } },
		]);
	});
});

describe("a request past its deadline", () => {
	test("is taken back with $/cancel_request, and a session agy still opens goes to the request's late answer", async () => {
		const { rpc, sent, writes, faults } = wire();
		const late: string[] = [];
		const answer = await rpc.request("session/new", {}, NewSessionResult, 20, (created) =>
			late.push(created.sessionId),
		);
		expect(answer).toEqual({ ok: false, failure: { message: "agy did not answer session/new within 0.02 s" } });
		const id = sent[0]?.id;
		expect(sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } });
		// protocol/v1/session-setup, "Creating a Session"
		writes({ jsonrpc: "2.0", id, result: { sessionId: "sess_abc123def456" } });
		expect(late).toEqual(["sess_abc123def456"]);
		writes({ jsonrpc: "2.0", id, result: { sessionId: "sess_again" } });
		expect(late).toEqual(["sess_abc123def456"]);
		expect(faults).toEqual([]);
	});

	test("answered -32800 as ACP's cancellation allows, or with no late answer to go to, ends quietly", async () => {
		const { rpc, sent, writes, faults } = wire();
		const late: string[] = [];
		await rpc.request("session/load", {}, AnyResult, 20, () => late.push("loaded"));
		// protocol/v1/cancellation, "$/cancel_request notification"
		writes({ jsonrpc: "2.0", id: sent[0]?.id, error: { code: -32800, message: "Request cancelled" } });
		await rpc.request("session/list", {}, ListSessionsResult, 20);
		writes({ jsonrpc: "2.0", id: sent.at(-2)?.id, result: { sessions: [] } });
		expect(late).toEqual([]);
		expect(faults).toEqual([]);
	});
});
