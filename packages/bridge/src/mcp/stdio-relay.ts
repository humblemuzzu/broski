/**
 * `<bridge> __mcp-relay`: the bridge's MCP server (`/mcp` on the loopback listener) as a stdio MCP server, for an agent
 * that starts the servers it is given rather than dialing URLs. Each line on stdin is one JSON-RPC message, POSTed with
 * the session's bearer token; what the server answers (a JSON body, or the messages of an event stream) goes to stdout
 * a line each. The endpoint, the token and the one certificate the relay trusts come in its environment, so no
 * argument shows the token. A request the bridge can no longer serve (the token revoked, the bridge gone) is answered
 * with an error, and the relay exits 1 saying why on stderr. stdin's end exits 0, hanging up every call still waiting,
 * which withdraws what it waits for.
 */

import { readFileSync } from "node:fs";
import { type JsonlItem, JsonlSplitter } from "../adapter-kit/jsonl";
import { MAX_MCP_REQUEST_BYTES } from "./http-server";
import { RequestId, rpcError } from "./json-rpc";
import { RELAY_CA_ENV, RELAY_TOKEN_ENV, RELAY_URL_ENV } from "./relay-names";

const INTERNAL_ERROR = -32603;

interface RelayTarget {
	readonly url: string;
	readonly token: string;
	/** PEM text of the certificate to trust. */
	readonly ca?: string;
}

/** The relay's target from its environment, or why there is none. */
function relayTarget(env: Readonly<Record<string, string | undefined>>): RelayTarget | string {
	const url = env[RELAY_URL_ENV];
	const token = env[RELAY_TOKEN_ENV];
	if (url === undefined || token === undefined || token === "")
		return `${RELAY_URL_ENV} and ${RELAY_TOKEN_ENV} are required`;
	if (!isLoopback(url)) return `${RELAY_URL_ENV} must name the bridge's loopback listener`;
	const caPath = env[RELAY_CA_ENV];
	if (caPath === undefined || caPath === "")
		return url.startsWith("https:") ? `${RELAY_CA_ENV} is required` : { url, token };
	try {
		return { url, token, ca: readFileSync(caPath, "utf8") };
	} catch (error) {
		return `cannot read ${RELAY_CA_ENV}: ${error instanceof Error ? error.message : String(error)}`;
	}
}

function isLoopback(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.hostname === "127.0.0.1";
	} catch {
		return false;
	}
}

class McpRelay {
	/** Settles with why the bridge can serve this relay no longer. */
	readonly broken: Promise<string>;
	private breakWith: (reason: string) => void = () => undefined;

	constructor(
		private readonly target: RelayTarget,
		private readonly write: (line: string) => void,
	) {
		this.broken = new Promise((resolve) => {
			this.breakWith = resolve;
		});
	}

	accept(item: JsonlItem): void {
		if (item.kind === "oversized") {
			this.write(JSON.stringify(rpcError(null, INTERNAL_ERROR, `a message of ${item.bytes} bytes is past the bound`)));
			return;
		}
		if (item.text.trim() !== "") void this.forward(item.text);
	}

	private async forward(text: string): Promise<void> {
		const id = requestIdOf(text);
		try {
			const response = await fetch(this.target.url, {
				method: "POST",
				headers: {
					authorization: `Bearer ${this.target.token}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
				},
				body: text,
				...(this.target.ca !== undefined && { tls: { ca: this.target.ca } }),
			});
			if (response.status === 401) return this.fail(id, "Broski no longer accepts this session's token");
			await this.relayed(response, id);
		} catch (error) {
			this.fail(id, `Broski's bridge cannot be reached: ${errorText(error)}`);
		}
	}

	private async relayed(response: Response, id: RequestId | undefined): Promise<void> {
		if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream") && response.body !== null) {
			for await (const data of eventData(response.body)) this.writeJson(data);
			return;
		}
		const body = await response.text();
		if (body === "") return;
		const message = parseJson(body);
		if (isRpcMessage(message)) this.write(JSON.stringify(message));
		else if (id !== undefined) {
			this.write(JSON.stringify(rpcError(id, INTERNAL_ERROR, `Broski answered HTTP ${response.status}`)));
		}
	}

	private writeJson(data: string): void {
		const message = parseJson(data);
		if (isRpcMessage(message)) this.write(JSON.stringify(message));
	}

	private fail(id: RequestId | undefined, reason: string): void {
		if (id !== undefined) this.write(JSON.stringify(rpcError(id, INTERNAL_ERROR, reason)));
		this.breakWith(reason);
	}
}

/** The `data` of each event in an event stream, its lines joined as the SSE format says. */
async function* eventData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffered = "";
	let data: string[] = [];
	for await (const chunk of body) {
		buffered += decoder.decode(chunk, { stream: true });
		let newline = buffered.indexOf("\n");
		while (newline !== -1) {
			const line = buffered.slice(0, newline).replace(/\r$/, "");
			buffered = buffered.slice(newline + 1);
			if (line === "" && data.length > 0) {
				yield data.join("\n");
				data = [];
			} else if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
			newline = buffered.indexOf("\n");
		}
	}
	if (data.length > 0) yield data.join("\n");
}

function requestIdOf(text: string): RequestId | undefined {
	const message = parseJson(text);
	if (typeof message !== "object" || message === null || !("method" in message) || !("id" in message)) return undefined;
	const id = RequestId.safeParse(message.id);
	return id.success ? id.data : undefined;
}

function isRpcMessage(value: unknown): value is object {
	return typeof value === "object" && value !== null && "jsonrpc" in value;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function runMcpRelay(): Promise<never> {
	const target = relayTarget(process.env);
	if (typeof target === "string") return exitWith(2, target);
	const relay = new McpRelay(target, (line) => process.stdout.write(`${line}\n`));
	void relay.broken.then((reason) => exitWith(1, reason));
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => void exitWith(0));
	const splitter = new JsonlSplitter(MAX_MCP_REQUEST_BYTES);
	for await (const chunk of process.stdin) for (const item of splitter.push(chunk)) relay.accept(item);
	for (const item of splitter.end()) relay.accept(item);
	return exitWith(0);
}

/** Once what was written to stdout has gone out. */
async function exitWith(code: number, reason?: string): Promise<never> {
	if (reason !== undefined) process.stderr.write(`broski mcp relay: ${reason}\n`);
	await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
	process.exit(code);
}
