/**
 * A store over a temp config dir with the real SDK bound to it (`isolated-sdk.ts`), a temp `HOME` (so the trash stays
 * in the temp tree) and a recording catalog. Nothing here reaches the real `~/.claude` or the real trash.
 */

import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { CatalogFeed } from "../../../../backends/claude-code/catalog-feed";
import { createOwnership } from "../../../../backends/claude-code/owned";
import type { ClaudeSdk, LiveOverlay, LiveRow, Ownership, SessionStore } from "../../../../backends/claude-code/ports";
import { createClaudeCodeServices } from "../../../../backends/claude-code/services";
import { createSessionStore } from "../../../../backends/claude-code/store/session-store";
import type { CatalogEvent, SessionId } from "../../../../contract";
import { type ClaudeHome, createClaudeHome } from "../../../helpers/claude-home";
import { isolatedClaudeSdk } from "../../helpers/isolated-sdk";
import { testHolders } from "../../helpers/test-holders";

export interface SdkCalls {
	getSessionInfo: number;
	getSessionMessages: number;
	/** The `offset` and `limit` of each `getSessionMessages` call, in order. */
	messageReads: { offset: number | undefined; limit: number | undefined }[];
	getSubagentMessages: number;
	listSessions: number;
	listSubagents: number;
	forkSession: number;
}

export class FakeLive implements LiveOverlay {
	readonly rows = new Map<SessionId, LiveRow>();
	row(sessionId: SessionId): LiveRow | undefined {
		return this.rows.get(sessionId);
	}
}

export interface StoreWorld {
	readonly home: ClaudeHome;
	readonly store: SessionStore;
	readonly ownership: Ownership;
	readonly sdk: ClaudeSdk;
	readonly calls: SdkCalls;
	readonly events: CatalogEvent[];
	readonly live: FakeLive;
	readonly stateDir: string;
	/** A project directory under the temp root, canonical like the cwd the core hands the adapter. */
	project(name: string): string;
	/** Reopens the store and the journal over the same files, as a bridge restart does. */
	restart(): Promise<void>;
	dispose(): Promise<void>;
}

function counting(sdk: ClaudeSdk, calls: SdkCalls): ClaudeSdk {
	const count =
		<A extends unknown[], R>(
			key: "getSessionInfo" | "getSubagentMessages" | "listSessions" | "listSubagents" | "forkSession",
			fn: (...args: A) => R,
		) =>
		(...args: A): R => {
			calls[key] += 1;
			return fn(...args);
		};
	return {
		...sdk,
		getSessionInfo: count("getSessionInfo", sdk.getSessionInfo),
		getSessionMessages: (sessionId, options) => {
			calls.getSessionMessages += 1;
			calls.messageReads.push({ offset: options?.offset, limit: options?.limit });
			return sdk.getSessionMessages(sessionId, options);
		},
		getSubagentMessages: count("getSubagentMessages", sdk.getSubagentMessages),
		listSessions: count("listSessions", sdk.listSessions),
		listSubagents: count("listSubagents", sdk.listSubagents),
		forkSession: count("forkSession", sdk.forkSession),
	};
}

/** `existing`: a home some other test bed made (a real CLI's); its owner cleans it up. */
export async function createStoreWorld(existing?: ClaudeHome): Promise<StoreWorld> {
	const home = existing ?? createClaudeHome({ git: false });
	const stateDir = join(home.root, "broski-state");
	const env = { CLAUDE_CONFIG_DIR: home.configDir, HOME: home.homeDir };
	const calls: SdkCalls = {
		getSessionInfo: 0,
		getSessionMessages: 0,
		messageReads: [],
		getSubagentMessages: 0,
		listSessions: 0,
		listSubagents: 0,
		forkSession: 0,
	};
	const real = isolatedClaudeSdk(env);
	const sdk = counting(real, calls);
	const events: CatalogEvent[] = [];
	const build = () => buildStore({ env, stateDir, sdk, events });
	let current = await build();
	return {
		home,
		get store() {
			return current.store;
		},
		get ownership() {
			return current.ownership;
		},
		sdk,
		calls,
		events,
		live: new FakeLive(),
		stateDir,
		project: (name) => {
			const dir = join(home.root, "projects", name);
			mkdirSync(dir, { recursive: true });
			return realpathSync(dir);
		},
		restart: async () => {
			current.store.dispose();
			current = await build();
		},
		dispose: async () => {
			current.store.dispose();
			await real.dispose();
			if (existing === undefined) home.cleanup();
		},
	};
}

/** The store and its ownership as `backend.ts` builds them, over the world's SDK; a restart builds them again. */
async function buildStore(world: {
	readonly env: Record<string, string>;
	readonly stateDir: string;
	readonly sdk: ClaudeSdk;
	readonly events: CatalogEvent[];
}): Promise<Pick<StoreWorld, "store" | "ownership">> {
	const services = createClaudeCodeServices({
		cli: { found: false, reason: "the store never starts a CLI" },
		env: world.env,
		stateDir: world.stateDir,
		holders: testHolders(world.stateDir),
		clientApp: "broski/store-test",
		sdk: world.sdk,
	});
	const ownership = createOwnership({ services });
	await ownership.load();
	const catalog = new CatalogFeed({ emit: (event) => world.events.push(event) });
	const store = createSessionStore({ services, catalog, ownership, terminal: { writing: async () => false } });
	return { store, ownership };
}
