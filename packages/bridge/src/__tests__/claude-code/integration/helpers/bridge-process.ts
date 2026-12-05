/**
 * A bridge's Claude Code backend in a process of its own, for a test to SIGKILL as a crash kills a bridge: nothing of it
 * is disposed. Built from the JSON config in argv, in the environment of the test's home (the CLI's and the SDK's).
 * Commands arrive on stdin, one JSON line each: `{"op":"open","modes"?}` answers `{"opened":sessionId}`,
 * `{"op":"prompt","text"}` answers `{"prompted":clientRequestId}`, `{"op":"mode","value"}` answers `{"moded":status}`.
 * Every event of the open session is printed as `{"event":…}`.
 */

import type { HolderSetup } from "../../../../adapter-kit/holder/link";
import { claudeCodeBackendFactory } from "../../../../backends/claude-code/factory";
import type { ModeSetting, OpenSession } from "../../../../contract";

export interface BridgeProcessConfig {
	readonly cli: string;
	readonly stateDir: string;
	readonly holders: HolderSetup;
	readonly cwd: string;
}

const config = JSON.parse(process.argv[2] ?? "{}") as BridgeProcessConfig;
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
const backend = await claudeCodeBackendFactory({
	cli: { found: true, path: config.cli },
	env,
	stateDir: config.stateDir,
	holders: config.holders,
	clientApp: "broski/bridge-process",
})({ catalog: { emit: () => undefined } });
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
let session: OpenSession | undefined;

async function run(command: { op: string; text?: string; value?: string; modes?: ModeSetting[] }): Promise<void> {
	if (command.op === "open") {
		const opened = await backend.open(
			{ kind: "new", options: { cwd: config.cwd, ...(command.modes && { modes: command.modes }) } },
			{ emit: (record) => print({ event: record.event }) },
		);
		if (opened.status === "rejected") throw new Error(opened.rejection.message);
		session = opened.session;
		print({ opened: opened.session.session.sessionId });
		return;
	}
	if (command.op === "prompt" && session?.control) {
		const clientRequestId = crypto.randomUUID();
		await session.control.prompt({ clientRequestId, mode: "start", text: command.text ?? "", attachments: [] });
		print({ prompted: clientRequestId });
	}
	if (command.op === "mode" && session?.control) {
		const answered = await session.control.setMode?.("permissions", command.value ?? "");
		print({ moded: answered?.status });
	}
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	pending += chunk;
	for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
		const line = pending.slice(0, newline);
		pending = pending.slice(newline + 1);
		void run(JSON.parse(line));
	}
});
