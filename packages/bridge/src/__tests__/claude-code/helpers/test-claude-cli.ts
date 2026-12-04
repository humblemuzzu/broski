import { createRequire } from "node:module";
import { claudeCliVersion } from "../../../doctor/checks/claude-cli";

/**
 * The `claude` binary the tests run: the one in the SDK's optional per-platform package in this checkout's
 * `node_modules`, the CLI the pinned SDK was released with (`EXPECTED_CLAUDE_CLI_VERSION`), so every machine and CI
 * run the tests against the same CLI whatever the developer has installed. `BROSKI_TEST_CLAUDE_CLI` names another
 * binary to run them against, such as the `claude` a user installed. The bridge itself never runs this one:
 * production runs the user's own `claude` (`server/claude-cli-path.ts`).
 */
export function testClaudeBinary(): string {
	const chosen = process.env.BROSKI_TEST_CLAUDE_CLI;
	if (chosen !== undefined && chosen !== "") return chosen;
	const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
	return createRequire(sdkEntry).resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
}

let version: string | undefined;

/** The version `testClaudeBinary()` reports, which is the pin's only when `BROSKI_TEST_CLAUDE_CLI` is unset. */
export function testClaudeVersion(): string {
	if (version !== undefined) return version;
	const ran = claudeCliVersion(testClaudeBinary());
	if ("error" in ran) throw new Error(`${testClaudeBinary()} --version failed: ${ran.error}`);
	version = ran.version;
	return version;
}
