/**
 * Where the CLI will not call the installed hook (adapter README D29), it fails open: the terminal's own prompt decides,
 * as it would with no hook at all.
 */

import { describe, expect, test } from "bun:test";
import { urlAllowedBy } from "../../../backends/claude-code/terminal/allowed-urls";
import { expectNoOrphans } from "../spike/rig/orphans";
import { CLI_TEST_MS, run, type Terminal } from "./hook-cli-rig";

expectNoOrphans();

describe("when the CLI will not call the hook, it fails open to the terminal", () => {
	const terminal: Terminal = { answersAfterMs: 250, behavior: "allow" };

	test.concurrent(
		"a certificate with no subject alternative name is refused even when NODE_EXTRA_CA_CERTS names it",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }), { san: false, terminal });
			expect(outcome.hookRequests).toBe(0);
			expect(outcome.promptAnswered).toBe(true);
			expect(outcome.wrote).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a URL the settings do not pin in allowedHttpHookUrls is not called",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }), {
				pinned: ["https://127.0.0.1:1/somewhere-else", "http://127.0.0.1:*/cc-terminal-hook"],
				terminal,
			});
			expect(urlAllowedBy("https://127.0.0.1:2/cc-terminal-hook", "http://127.0.0.1:*/cc-terminal-hook")).toBe(false);
			expect(outcome.hookRequests).toBe(0);
			expect(outcome.promptAnswered).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a pattern whose path differs from ours only in case does not let the CLI call the hook, as allowed-urls.ts reads it",
		async () => {
			const pattern = "https://127.0.0.1:*/CC-Terminal-Hook";
			const outcome = await run(async () => ({ behavior: "allow" }), { pinned: [pattern], terminal });
			expect(urlAllowedBy("https://127.0.0.1:2/cc-terminal-hook", pattern)).toBe(false);
			expect(outcome.hookRequests).toBe(0);
			expect(outcome.promptAnswered).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a hook whose bridge is gone (nothing listens at its URL) leaves the prompt to the terminal",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }), { bridgeGone: true, terminal });
			expect(outcome.hookRequests).toBe(0);
			expect(outcome.promptAnswered).toBe(true);
			expect(outcome.wrote).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a good certificate nobody told the CLI to trust is refused",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }), { namesCertificate: false, terminal });
			expect(outcome.hookRequests).toBe(0);
			expect(outcome.promptAnswered).toBe(true);
		},
		CLI_TEST_MS,
	);
});
