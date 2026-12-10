import { describe, expect, test } from "bun:test";
import type { UsageCall, UsageTokens } from "../stats/core/call";
import { canonicalProvider, isPlanProvider, modelCandidates } from "../stats/core/normalize";
import { PriceBook } from "../stats/core/prices/book";
import { mergeCatalogs, parseLitellm, parseModelsDev } from "../stats/core/prices/catalog";
import { CURATED } from "../stats/core/prices/data";
import { isPeakAt, priceMultiplierAt } from "../stats/core/prices/deepseek-peak";
import { bundledCatalog } from "../stats/core/prices/snapshot";
import type { CatalogCard } from "../stats/core/prices/types";

const at = (iso: string) => Date.parse(iso);
const NOV_20 = at("2026-11-20T12:00:00Z");

function call(provider: string, model: string, t: Partial<UsageTokens>, extra: Partial<UsageCall> = {}): UsageCall {
	return {
		key: "k",
		ms: NOV_20,
		provider,
		model,
		tokens: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, reasoning: 0, ...t },
		kind: "main",
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: undefined,
		trustStored: false,
		effort: undefined,
		error: false,
		aborted: false,
		durationMs: 0,
		agent: undefined,
		...extra,
	};
}

const book = new PriceBook(CURATED, bundledCatalog());
const total = (c: UsageCall) => book.price(c).cost.total;

describe("official prices", () => {
	test("each bucket at its rate, 1h cache writes at twice the input price", () => {
		const p = book.price(
			call("anthropic", "claude-opus-5-5", {
				input: 1e6,
				output: 1e6,
				cacheRead: 1e6,
				cacheWrite: 2e6,
				cacheWrite1h: 1e6,
			}),
		);
		expect(p.source).toBe("official");
		expect(p.cost).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 + 8, fees: 0, total: 37.2 });
	});

	test("Haiku 5.5 bills the whole request at the long rate once the prompt passes 100,000 tokens", () => {
		expect(total(call("anthropic", "claude-haiku-5-5", { input: 100_000 }))).toBeCloseTo(0.01, 12);
		const over = book.price(call("anthropic", "claude-haiku-5-5", { input: 50_001, cacheRead: 50_000, output: 1_000 }));
		expect(over.tierFrom).toBe(100_001);
		expect(over.cost.total).toBeCloseTo((50_001 * 0.5 + 50_000 * 0.05 + 1_000 * 2.5) / 1e6, 12);
	});

	test("xAI's long-context rates start at 200,000 prompt tokens exactly", () => {
		expect(book.price(call("xai", "grok-4.6", { input: 199_999 })).tierFrom).toBe(0);
		expect(total(call("xai", "grok-4.6", { input: 200_000 }))).toBeCloseTo(0.8, 12);
	});

	test("dated prices: Sonnet 5.5 cache reads, Gemini 4 Carbon's intro period, Opus 4.6's 1M-beta premium", () => {
		expect(
			total(call("anthropic", "claude-sonnet-5-5", { cacheRead: 1e6 }, { ms: at("2026-10-06T23:59:59Z") })),
		).toBeCloseTo(0.2, 12);
		expect(
			total(call("anthropic", "claude-sonnet-5-5", { cacheRead: 1e6 }, { ms: at("2026-10-07T00:00:00Z") })),
		).toBeCloseTo(0.1, 12);
		expect(total(call("google", "gemini-4-carbon", { input: 1e6 }, { ms: at("2026-11-30T23:00:00Z") }))).toBeCloseTo(
			2,
			12,
		);
		expect(total(call("google", "gemini-4-carbon", { input: 1e6 }, { ms: at("2026-12-01T00:00:00Z") }))).toBeCloseTo(
			4,
			12,
		);
		expect(
			total(call("anthropic", "claude-opus-4-6", { input: 250_000 }, { ms: at("2026-02-20T00:00:00Z") })),
		).toBeCloseTo(2.5, 12);
		expect(
			total(call("anthropic", "claude-opus-4-6", { input: 250_000 }, { ms: at("2026-04-20T00:00:00Z") })),
		).toBeCloseTo(1.25, 12);
	});

	test("speeds replace the rates; ultrafast GPT-6.2 goes from 3x to 6x on March 1, 2027 Pacific", () => {
		const fast = book.price(call("anthropic", "claude-opus-5-5", { output: 1e6 }, { speed: "fast" }));
		expect(fast.cost.total).toBeCloseTo(40, 12);
		expect(fast.speedPremium).toBeCloseTo(20, 12);
		expect(
			total(call("openai", "gpt-6.2-sol", { input: 1e6 }, { speed: "ultrafast", ms: at("2027-03-01T07:59:59Z") })),
		).toBeCloseTo(6, 12);
		expect(
			total(call("openai", "gpt-6.2-sol", { input: 1e6 }, { speed: "ultrafast", ms: at("2027-03-01T08:00:00Z") })),
		).toBeCloseTo(12, 12);
		const flex = book.price(call("openai", "gpt-6-astra", { input: 1e6 }, { speed: "flex" }));
		expect(flex.cost.total).toBeCloseTo(5, 12);
		expect(flex.speedPremium).toBe(0);
	});

	test("US-only inference multiplies every token price by 1.1; web searches are a fee per request", () => {
		expect(total(call("anthropic", "claude-opus-5-5", { input: 1e6 }, { geo: "us" }))).toBeCloseTo(4.4, 12);
		const p = book.price(call("anthropic", "claude-opus-5-5", {}, { webSearches: 3 }));
		expect(p.cost.fees).toBeCloseTo(0.03, 12);
		expect(p.cost.total).toBeCloseTo(0.03, 12);
	});

	test("DeepSeek bills peak hours at twice off-peak, never on Beijing weekends or Chinese holidays", () => {
		expect(total(call("deepseek", "deepseek-flash", { input: 1e6 }, { ms: at("2026-11-19T02:00:00Z") }))).toBeCloseTo(
			0.3,
			12,
		);
		expect(total(call("deepseek", "deepseek-flash", { input: 1e6 }, { ms: at("2026-11-19T05:00:00Z") }))).toBeCloseTo(
			0.15,
			12,
		);
		expect(priceMultiplierAt(new Date("2026-11-21T02:00:00Z"))).toBe(1);
		expect(isPeakAt(new Date("2026-10-02T02:00:00Z"))).toBe(false);
		expect(priceMultiplierAt(new Date("2026-08-14T02:00:00Z"))).toBe(1);
	});

	test("cache savings are what reads saved against the input price, less what writes cost above it", () => {
		const p = book.price(call("anthropic", "claude-opus-5-5", { cacheRead: 1e6, cacheWrite: 1e5 }));
		expect(p.cacheSavings).toBeCloseTo((1e6 * (4 - 0.2)) / 1e6 - (1e5 * (5 - 4)) / 1e6, 12);
	});
});

describe("model ids and providers", () => {
	test("dated, wrapped, effort-suffixed and display-name ids resolve to the vendor's model", () => {
		for (const [provider, model, id] of [
			["anthropic", "claude-sonnet-4-20250514", "claude-sonnet-4"],
			["anthropic", "claude-opus-4-6[1m]", "claude-opus-4-6"],
			["bedrock", "us.anthropic.claude-opus-4-6-v1:0", "claude-opus-4-6"],
			["agy", "gemini-4-neon-high", "gemini-4-neon"],
			["google", "Gemini 4 Neon (High)", "gemini-4-neon"],
			["google", "gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen"],
			["antigravity", "gemini-3-8-flash", "gemini-3.8-flash"],
			["river", "deepseek-ai/DeepSeek-V4.1-Flash", "deepseek-flash"],
			["claude-bridge", "claude-opus-4-6", "claude-opus-4-6"],
			["zai-coding-plan", "glm-5.1", "glm-5.1"],
		] as const) {
			const p = book.price(call(provider, model, { input: 1e6 }));
			expect(p.source).toBe("official");
			expect(p.model).toBe(id);
		}
	});

	test("subscription providers are priced at the vendor's per-token rate, not their $0 rows", () => {
		const codex = book.price(call("openai-codex", "gpt-5.5", { input: 1e5 }));
		expect(codex.source).toBe("catalog");
		expect(codex.cost.total).toBeGreaterThan(0);
		expect(book.price(call("kimi-coding", "k2p6", { input: 1e6 })).model).toBe("kimi-k2.6");
	});

	test("Pi's Google AI Ultra plan is Google's subscription, priced at Google's own rate", () => {
		expect(canonicalProvider("google-ai-ultra")).toBe("google");
		expect(isPlanProvider("google-ai-ultra")).toBe(true);
		const ultra = book.price(call("google-ai-ultra", "gemini-4-neon", { input: 1e6 }));
		expect(ultra).toMatchObject({ source: "official", model: "gemini-4-neon" });
		expect(ultra.cost.total).toBe(book.price(call("google", "gemini-4-neon", { input: 1e6 })).cost.total);
		expect(ultra.cost.total).toBeGreaterThan(0);
	});

	test("free and local models are free; a model nothing prices stays unpriced, never guessed", () => {
		for (const [provider, model] of [
			["opencode", "grok-code"],
			["opencode", "big-pickle"],
			["opencode", "deepseek-v4-flash-free"],
			["ollama", "inkling-2-mini:26b"],
		] as const) {
			expect(book.price(call(provider, model, { input: 1e6 })).source).toBe("free");
		}
		const unknown = book.price(call("sakana", "fugu", { input: 1e6 }));
		expect(unknown.source).toBe("unpriced");
		expect(unknown.cost.total).toBe(0);
		expect(book.price(call("anthropic", "claude-opus-5-1", { input: 1e6 })).source).toBe("unpriced");
	});

	test("candidates keep the exact id first and strip one wrapper at a time", () => {
		expect(modelCandidates("gemini-4-hydrogen-tiered-high")).toEqual([
			"gemini-4-hydrogen-tiered-high",
			"gemini-4-hydrogen-tiered",
			"gemini-4-hydrogen",
		]);
		expect(modelCandidates("claude-opus-4.6")).toEqual(["claude-opus-4.6", "claude-opus-4-6"]);
	});
});

describe("stored costs", () => {
	test("a trusted stored cost stands, its parts scaled from the list price", () => {
		const p = book.price(
			call("anthropic", "claude-opus-5-5", { input: 1e6, output: 1e6 }, { storedUsd: 12, trustStored: true }),
		);
		expect(p.source).toBe("stored");
		expect(p.cost.total).toBe(12);
		expect(p.cost.input + p.cost.output).toBeCloseTo(12, 12);
	});

	test("an untrusted stored cost is recomputed; it stands only for a model nothing prices", () => {
		expect(total(call("anthropic", "claude-opus-5-5", { input: 1e6 }, { storedUsd: 99 }))).toBeCloseTo(4, 12);
		const unknown = book.price(call("sakana", "fugu", { input: 1e6 }, { storedUsd: 0.5 }));
		expect(unknown.source).toBe("stored");
		expect(unknown.cost.total).toBe(0.5);
	});
});

describe("catalogs", () => {
	test("LiteLLM: every per-token tier threshold, 1h writes, priority rates; second listings fill gaps only", () => {
		const cards = parseLitellm({
			"claude-x": {
				litellm_provider: "anthropic",
				input_cost_per_token: 1e-7,
				output_cost_per_token: 5e-7,
				cache_creation_input_token_cost_above_1hr: 2e-7,
				input_cost_per_token_above_100k_tokens: 5e-7,
				output_cost_per_token_above_100k_tokens: 2.5e-6,
			},
			"xai/grok-x": {
				litellm_provider: "xai",
				input_cost_per_token: 2e-6,
				output_cost_per_token: 6e-6,
				input_cost_per_token_above_200k_tokens: 4e-6,
				output_cost_per_token_above_200k_tokens: 1.2e-5,
			},
			"gpt-x": {
				litellm_provider: "openai",
				input_cost_per_token: 2.5e-6,
				output_cost_per_token: 1.5e-5,
				input_cost_per_token_priority: 5e-6,
				output_cost_per_token_priority: 3e-5,
			},
			"vertex_ai/gemini-x": {
				litellm_provider: "vertex_ai-language-models",
				input_cost_per_token: 9e-6,
				output_cost_per_token: 9e-6,
			},
			"gemini/gemini-x": { litellm_provider: "gemini", input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
			"bedrock/claude-x": { litellm_provider: "bedrock", input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
		});
		expect(cards.get("anthropic/claude-x")).toEqual({
			input: 0.1,
			output: 0.5,
			cacheWrite1h: 0.2,
			tiers: [{ fromPrompt: 100_001, input: 0.5, output: 2.5 }],
		});
		expect(cards.get("xai/grok-x")?.tiers?.[0]?.fromPrompt).toBe(200_000);
		expect(cards.get("openai/gpt-x")?.fast).toEqual({ input: 5, output: 30 });
		expect(cards.get("google/gemini-x")?.input).toBe(3);
		expect([...cards.keys()].some((k) => k.startsWith("bedrock"))).toBe(false);
	});

	test("models.dev: context tiers by size, router ids without their vendor prefix; LiteLLM wins a shared key", () => {
		const md = parseModelsDev({
			openai: {
				models: {
					"gpt-x": {
						cost: {
							input: 2.5,
							output: 15,
							tiers: [{ input: 5, output: 22.5, tier: { type: "context", size: 272000 } }],
						},
					},
				},
			},
			openrouter: { models: { "meta/muse-x": { cost: { input: 1.25, output: 4.25 } } } },
		});
		expect(md.get("openai/gpt-x")?.tiers?.[0]?.fromPrompt).toBe(272_001);
		expect(md.get("openrouter/muse-x")?.input).toBe(1.25);
		const merged = mergeCatalogs(new Map<string, CatalogCard>([["openai/gpt-x", { input: 9, output: 9 }]]), md);
		expect(merged.get("openai/gpt-x")?.input).toBe(9);
		expect(merged.get("openrouter/muse-x")?.input).toBe(1.25);
	});
});
