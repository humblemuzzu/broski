/**
 * bun scripts/prices.ts snapshot           rebuild src/stats/core/prices/snapshot.json from LiteLLM and models.dev
 * bun scripts/prices.ts snapshot --check   exit 1, naming the cards, when today's catalogs differ from the snapshot
 * bun scripts/prices.ts verify             re-read every curated price's source page and compare it with both catalogs
 *
 * `verify` exits 1 when a source page is unreachable, a quoted sentence is gone, or a curated price differs from
 * both catalogs; each finding names the model, the field and the three values.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	LITELLM_URL,
	MODELS_DEV_URL,
	mergeCatalogs,
	parseLitellm,
	parseModelsDev,
} from "../src/stats/core/prices/catalog";
import { CURATED } from "../src/stats/core/prices/data";
import type { CatalogCard, CuratedModel, PricePeriod, Rates, VendorPrices } from "../src/stats/core/prices/types";

const SNAPSHOT = join(import.meta.dir, "..", "src", "stats", "core", "prices", "snapshot.json");
const FIELDS = ["input", "output", "cacheRead", "cacheWrite5m", "cacheWrite1h"] as const;

async function json(url: string): Promise<Record<string, unknown>> {
	const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
	return (await res.json()) as Record<string, unknown>;
}

async function catalogs(): Promise<{ litellm: Map<string, CatalogCard>; modelsDev: Map<string, CatalogCard> }> {
	const [litellm, modelsDev] = await Promise.all([json(LITELLM_URL), json(MODELS_DEV_URL)]);
	return { litellm: parseLitellm(litellm), modelsDev: parseModelsDev(modelsDev) };
}

function changedCards(now: Record<string, CatalogCard>): string[] {
	const before = (JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { cards: Record<string, CatalogCard> }).cards;
	const keys = [...new Set([...Object.keys(before), ...Object.keys(now)])].sort();
	return keys.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(now[k]));
}

async function snapshot(check: boolean): Promise<void> {
	const { litellm, modelsDev } = await catalogs();
	const cards = Object.fromEntries(mergeCatalogs(litellm, modelsDev));
	if (check) {
		const changed = changedCards(cards);
		for (const key of changed.slice(0, 50)) console.log(`changed: ${key}`);
		console.log(`${changed.length} of ${Object.keys(cards).length} cards differ from the snapshot`);
		if (changed.length) process.exitCode = 1;
		return;
	}
	const body = { generated: new Date().toISOString().slice(0, 10), cards };
	writeFileSync(SNAPSHOT, `${JSON.stringify(body, null, "\t")}\n`);
	console.log(
		`${Object.keys(cards).length} cards (${litellm.size} LiteLLM, ${modelsDev.size} models.dev) → ${SNAPSHOT}`,
	);
}

/**
 * Text as a quote is compared: straight quotes, no markdown code ticks, single spaces. A page may render the same
 * sentence with curly or straight apostrophes, or with `<code>` where the quote has backticks.
 */
function comparable(text: string): string {
	return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/`/g, "").replace(/\s+/g, " ").trim();
}

/** Page text with tags and entities collapsed, so a quoted sentence matches however the page wraps it. */
function pageText(html: string): string {
	return comparable(
		html
			.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<\/?(code|a|span|strong|em|b|i|kbd|sup|sub)\b[^>]*>/gi, "")
			.replace(/<[^>]+>/g, " ")
			.replace(/&rsquo;|&#8217;|&#39;|&#x27;|&apos;/g, "'")
			.replace(/&amp;/g, "&")
			.replace(/&quot;/g, '"')
			.replace(/&nbsp;/g, " "),
	);
}

/**
 * A catalog's cache-write price, where the comparison is meaningful. Outside Anthropic the catalogs write 0 for a
 * vendor that publishes no write price; the curated card then says what a written token costs (plain input).
 */
function catalogValue(vendor: string, field: (typeof FIELDS)[number], value: number | undefined): number | undefined {
	const write = field === "cacheWrite5m" || field === "cacheWrite1h";
	return write && vendor !== "anthropic" && value === 0 ? undefined : value;
}

function current(periods: readonly PricePeriod[]): PricePeriod | undefined {
	const now = Date.now();
	return periods.find((p) => (!p.from || Date.parse(p.from) <= now) && (!p.to || now < Date.parse(p.to)));
}

function differs(a: number, b: number | undefined): boolean {
	return b !== undefined && Math.abs(a - b) > 1e-9 * Math.max(1, Math.abs(a));
}

type Catalogs = Awaited<ReturnType<typeof catalogs>>;
type Findings = { problems: string[]; notes: string[] };

/** Source pages, each fetched once; an unreachable page is a problem and reads as empty. */
function pageReader(found: Findings): (url: string) => Promise<string> {
	const pages = new Map<string, Promise<string>>();
	const read = async (url: string): Promise<string> => {
		try {
			const headers = { "user-agent": "Mozilla/5.0 broski-prices-verify" };
			const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers });
			if (res.ok) return pageText(await res.text());
			found.problems.push(`${url}: HTTP ${res.status}`);
		} catch (error) {
			found.problems.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return "";
	};
	return (url) => pages.get(url) ?? pages.set(url, read(url)).get(url)!;
}

/** A curated model's prices in force today against both catalogs: a problem when both disagree, a note when one does. */
function compareRates(vendor: string, model: CuratedModel, c: Catalogs, found: Findings): void {
	const rates: Rates | undefined = current(model.periods)?.rates;
	if (!rates) return;
	const id = [model.id, ...(model.aliases ?? [])].find(
		(x) => c.litellm.has(`${vendor}/${x}`) || c.modelsDev.has(`${vendor}/${x}`),
	);
	if (!id) return;
	for (const field of FIELDS) {
		const ours = rates[field];
		const lv = catalogValue(vendor, field, c.litellm.get(`${vendor}/${id}`)?.[field]);
		const mv = catalogValue(vendor, field, c.modelsDev.get(`${vendor}/${id}`)?.[field]);
		const line = `${vendor}/${id} ${field}: curated ${ours}, LiteLLM ${lv ?? "-"}, models.dev ${mv ?? "-"}`;
		if (differs(ours, lv) && differs(ours, mv)) found.problems.push(line);
		else if (differs(ours, lv) || differs(ours, mv)) found.notes.push(line);
	}
}

function catalogOnly(vendor: VendorPrices, c: Catalogs): string[] {
	const curated = new Set(vendor.models.flatMap((m) => [m.id, ...(m.aliases ?? [])]));
	const prefix = `${vendor.vendor}/`;
	const ids = [...c.litellm.keys(), ...c.modelsDev.keys()]
		.filter((k) => k.startsWith(prefix))
		.map((k) => k.slice(prefix.length));
	return [...new Set(ids.filter((id) => !curated.has(id)))].sort();
}

async function verify(): Promise<void> {
	const c = await catalogs();
	const found: Findings = { problems: [], notes: [] };
	const page = pageReader(found);
	for (const vendor of CURATED) {
		await page(vendor.url);
		for (const model of vendor.models) {
			const source = model.source ?? vendor.url;
			const text = await page(source);
			for (const quote of model.quotes ?? []) {
				if (text && !text.includes(comparable(quote)))
					found.problems.push(`${vendor.vendor}/${model.id}: "${quote}" is no longer on ${source}`);
			}
			compareRates(vendor.vendor, model, c, found);
		}
		const unlisted = catalogOnly(vendor, c);
		if (unlisted.length)
			found.notes.push(`${vendor.vendor}: catalog-only models (priced from the catalogs): ${unlisted.join(", ")}`);
	}
	for (const n of found.notes) console.log(`note: ${n}`);
	for (const p of found.problems) console.log(`PROBLEM: ${p}`);
	console.log(found.problems.length ? `${found.problems.length} problem(s)` : "curated prices match their sources");
	if (found.problems.length) process.exit(1);
}

const command = process.argv[2];
if (command === "snapshot") await snapshot(process.argv[3] === "--check");
else if (command === "verify") await verify();
else {
	console.error("usage: bun scripts/prices.ts snapshot [--check] | verify");
	process.exit(2);
}
