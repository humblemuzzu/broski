import { describe, test } from "bun:test";
import { CONFORMANCE_RULES, checkRule } from "../../../contract/testing/conformance";
import { expectNoOrphans } from "../spike/rig/orphans";
import { claudeCodeConformanceKit } from "./driver";

/** A real CLI start is 0.2–3 s, so a rule gets far more than the fake's 2 s. */
const RULE_MS = 15_000;
const MAX_CONCURRENT_RULES = 6;

let active = 0;
const waiters: (() => void)[] = [];

async function withSlot<T>(run: () => Promise<T>): Promise<T> {
	while (active >= MAX_CONCURRENT_RULES) {
		await new Promise<void>((resolve) => waiters.push(resolve));
	}
	active += 1;
	try {
		return await run();
	} finally {
		active -= 1;
		waiters.shift()?.();
	}
}

describe("the Claude Code adapter against the real CLI", () => {
	expectNoOrphans();
	describe("claude-code conforms to the backend contract", () => {
		for (const rule of CONFORMANCE_RULES) {
			test.concurrent(
				rule.name,
				() =>
					withSlot(async () => {
						const kit = claudeCodeConformanceKit(RULE_MS);
						try {
							await checkRule(kit.factory, rule, RULE_MS);
						} finally {
							await kit.dispose();
						}
					}),
				RULE_MS * 20,
			);
		}
	});
});
