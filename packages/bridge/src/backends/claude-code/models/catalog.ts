/** The `CatalogueAccess` `backend.ts` builds: `initialize` answers by cwd, cached (D7), and what they list. */

import { realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ResolvedSettings, SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";
import { isRejected, rejected } from "../../../adapter-kit/rejections";
import type {
	BackendStatus,
	CommandsListResult,
	ModelId,
	ModelSummary,
	ModelsListResult,
	ModesListResult,
	Rejected,
	StatusIssue,
} from "../../../contract";
import { commandsOf } from "../commands";
import { permissionsAxis } from "../modes";
import { permissionSettings } from "../permission-modes";
import type { CatalogueAccess } from "../ports/catalogue";
import type { CatalogueDeps } from "../ports/deps";
import { type ProbeOutcome, probeInitialize } from "../process/probe";
import type { ClaudeCodeServices, CliLocation } from "../services";
import { claudeCodeStatus, type StatusSource } from "../status";
import { blockedHookIssue } from "../terminal/hook-blocked";
import { CatalogCache, type CatalogEntry } from "./catalog-cache";
import { listedModelIdOf, modelSummaries } from "./model-list";
import { MCP_NOT_APPLIED, SIDELOAD_BLOCKED, sideloadBlockedBy } from "./notify-issues";
import { startRejected } from "./startup-failures";

/** A status reuses the newest answer this young; older, it asks the CLI again, so a sign-in shows within a minute. */
export const STATUS_FRESH_MS = 60_000;

const CATALOG_SCOPES = ["models", "commands", "modes"] as const;

type Probed = { readonly kind: "answered"; readonly entry: CatalogEntry } | Extract<ProbeOutcome, { kind: "failed" }>;

/**
 * The binary itself, not the native installer's `~/.local/bin/claude` link, which each update points elsewhere, with its
 * size and mtime, which an update in place (npm's, at the same path) changes.
 */
function binaryOf(cli: CliLocation): string {
	if (!cli.found) return "";
	try {
		const path = realpathSync(cli.path);
		const { size, mtimeMs } = statSync(path);
		return JSON.stringify([path, size, mtimeMs]);
	} catch {
		return cli.path;
	}
}

class Catalogue implements CatalogueAccess {
	private readonly cache: CatalogCache;
	private readonly inflight = new Map<string, Promise<Probed>>();
	private readonly running = new Set<Promise<Probed>>();
	private readonly closing = new AbortController();
	private generation = 0;
	private latest: { readonly at: number; readonly init: SDKControlInitializeResponse } | undefined;
	/** Only the user's and the managed settings: they hold for every project, as a status does. */
	private settings: Promise<ResolvedSettings | undefined> | undefined;
	private mcpNotApplied = false;
	/** The CLI refused a launch for the bridge's MCP server: managed settings block it whatever `resolveSettings` says. */
	private refusedSideload = false;

	constructor(
		private readonly services: ClaudeCodeServices,
		private readonly feed: CatalogueDeps["catalog"],
	) {
		this.cache = new CatalogCache({
			path: join(services.stateDir, "catalog.json"),
			binary: binaryOf(services.cli),
			cliVersion: () => this.latest?.init.claude_code_version,
			now: () => services.clock.now(),
		});
	}

	initialize(cwd: string): Promise<SDKControlInitializeResponse | Rejected> {
		return this.read(async () => {
			const entry = await this.entryFor(cwd, false);
			return isRejected(entry) ? entry : entry.init;
		});
	}

	observe(cwd: string, init: SDKControlInitializeResponse, mcpSent: boolean): void {
		if (this.closing.signal.aborted) return;
		this.latest = { at: this.services.clock.now(), init };
		void this.cache.refresh(cwd, init);
		if (!mcpSent) return;
		this.mcpNotApplied = init.mcp_servers_applied !== true;
		if (this.mcpNotApplied)
			process.stderr.write(`[claude-code] ${cwd}: Claude Code did not take Broski's MCP server at launch\n`);
	}

	invalidate(cwd?: string): void {
		this.generation += 1;
		this.inflight.clear();
		this.settings = undefined;
		this.refusedSideload = false;
		if (cwd === undefined) this.latest = undefined;
		void this.cache.drop(cwd);
		for (const scope of CATALOG_SCOPES) this.feed.emit({ type: "catalog_invalidated", scope });
	}

	async sideloadBlocked(): Promise<boolean> {
		if (this.refusedSideload) return true;
		const resolved = await this.userSettings(false);
		return resolved !== undefined && sideloadBlockedBy(resolved);
	}

	sideloadRefused(): void {
		this.refusedSideload = true;
	}

	models(cwd: string | undefined): Promise<ModelsListResult> {
		return this.read(async () => {
			const entry = await this.entryFor(cwd, false);
			return isRejected(entry) ? entry : { status: "accepted", models: modelSummaries(entry.init.models) };
		});
	}

	commands(cwd: string | undefined): Promise<CommandsListResult> {
		return this.read(async () => {
			const entry = await this.entryFor(cwd, true);
			if (isRejected(entry)) return entry;
			return {
				status: "accepted",
				commands: commandsOf(entry.init.commands, new Set(entry.skills)),
			};
		});
	}

	modes(cwd: string | undefined): Promise<ModesListResult> {
		return this.read(async () => {
			const [entry, permissions] = await Promise.all([
				this.entryFor(cwd, false),
				permissionSettings(this.services.sdk, cwd, this.services.mayBypassPermissions),
			]);
			return isRejected(entry)
				? entry
				: { status: "accepted", modes: [permissionsAxis(entry.init.models, permissions)] };
		});
	}

	model(cwd: string, modelId: ModelId): Promise<ModelSummary | Rejected | undefined> {
		return this.read(async () => {
			const entry = await this.entryFor(cwd, false);
			return isRejected(entry) ? entry : modelSummaries(entry.init.models).find((model) => model.id === modelId);
		});
	}

	async listedModelId(cwd: string, wireModel: string): Promise<ModelId | undefined> {
		const entry = await this.read(() => this.entryFor(cwd, false));
		return isRejected(entry) ? undefined : listedModelIdOf(entry.init.models, wireModel);
	}

	async cliVersion(cwd: string): Promise<string | undefined> {
		if (this.latest !== undefined) return this.latest.init.claude_code_version;
		const init = await this.initialize(cwd);
		return isRejected(init) ? undefined : init.claude_code_version;
	}

	async status(): Promise<BackendStatus> {
		const { cli, expectedCliVersion } = this.services;
		try {
			const source: StatusSource = cli.found ? await this.statusSource() : { kind: "missing", reason: cli.reason };
			const status = claudeCodeStatus(source, expectedCliVersion);
			const issues = await this.settingsIssues();
			return issues.length === 0 ? status : { ...status, issues: [...status.issues, ...issues] };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return claudeCodeStatus({ kind: "unreadable", installed: cli.found, reason }, expectedCliVersion);
		}
	}

	async dispose(): Promise<void> {
		this.closing.abort();
		this.inflight.clear();
		await Promise.allSettled([...this.running]);
	}

	/** A status reads the settings afresh; a launch takes the last read until an invalidation drops it. */
	private userSettings(fresh: boolean): Promise<ResolvedSettings | undefined> {
		if (fresh || this.settings === undefined)
			this.settings = this.services.sdk.resolveSettings({ settingSources: ["user"] }).catch(() => undefined);
		return this.settings;
	}

	private async settingsIssues(): Promise<StatusIssue[]> {
		const resolved = await this.userSettings(true);
		const hook = resolved && this.services.terminal.hookAsks !== undefined ? blockedHookIssue(resolved) : undefined;
		return [hook, this.notifyIssue(resolved)].filter((issue) => issue !== undefined);
	}

	private notifyIssue(resolved: ResolvedSettings | undefined): StatusIssue | undefined {
		if (this.services.mcpServer === undefined) return undefined;
		if (this.refusedSideload || (resolved !== undefined && sideloadBlockedBy(resolved))) return SIDELOAD_BLOCKED;
		return this.mcpNotApplied ? MCP_NOT_APPLIED : undefined;
	}

	private async read<T>(work: () => Promise<T | Rejected>): Promise<T | Rejected> {
		try {
			return await work();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return rejected("backend_error", `the Claude Code catalogue failed: ${reason}`);
		}
	}

	/**
	 * Where a probe runs when no project is named: a folder of ours, never the user's home, whose `.claude` the CLI would
	 * read as a project's own.
	 */
	private async neutralCwd(): Promise<string> {
		await mkdir(this.services.stateDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
		return this.services.stateDir;
	}

	private async statusSource(): Promise<StatusSource> {
		const latest = this.latest;
		if (latest && this.services.clock.now() - latest.at < STATUS_FRESH_MS)
			return { kind: "answered", init: latest.init };
		const probed = await this.probe(await this.neutralCwd());
		return probed.kind === "answered"
			? { kind: "answered", init: probed.entry.init }
			: { kind: "refused", failure: probed.failure };
	}

	private async entryFor(cwd: string | undefined, needSkills: boolean): Promise<CatalogEntry | Rejected> {
		const key = cwd ?? (await this.neutralCwd());
		const cached = await this.cache.get(key);
		if (cached && (!needSkills || cached.skills !== undefined)) return cached;
		const probed = await this.probe(key);
		if (probed.kind === "answered") return probed.entry;
		return cached ?? startRejected(probed.failure);
	}

	private probe(key: string): Promise<Probed> {
		const running = this.inflight.get(key);
		if (running) return running;
		const work = this.runProbe(key, this.generation).finally(() => {
			if (this.inflight.get(key) === work) this.inflight.delete(key);
			this.running.delete(work);
		});
		this.inflight.set(key, work);
		this.running.add(work);
		return work;
	}

	private async runProbe(key: string, startedAt: number): Promise<Probed> {
		const outcome = await probeInitialize(this.services, key, this.closing.signal);
		if (outcome.kind === "failed") return outcome;
		const { init, skills } = outcome.answer;
		const entry: CatalogEntry = { at: this.services.clock.now(), init, skills };
		if (startedAt === this.generation && !this.closing.signal.aborted) {
			this.latest = { at: entry.at, init };
			await this.cache.set(key, entry);
		}
		return { kind: "answered", entry };
	}
}

export function createCatalogue(deps: CatalogueDeps): CatalogueAccess {
	return new Catalogue(deps.services, deps.catalog);
}
