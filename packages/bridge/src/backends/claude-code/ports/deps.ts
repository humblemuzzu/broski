/** What `backend.ts` hands each lane's entry point: frozen, so every lane builds against the same wiring. */

import type { SessionId } from "../../../contract";
import type { CatalogFeed } from "../catalog-feed";
import type { LiveImageCache } from "../live/image-cache";
import type { ClaudeCodeServices } from "../services";
import type { AskDeskFactory } from "./asks";
import type { CatalogueAccess } from "./catalogue";
import type { MappingPort } from "./mapping";
import type { Ownership, SessionStore } from "./store";
import type { Hosted, TerminalPresence } from "./terminal";

export interface OwnershipDeps {
	readonly services: ClaudeCodeServices;
}

export interface StoreDeps {
	readonly services: ClaudeCodeServices;
	readonly catalog: CatalogFeed;
	readonly ownership: Ownership;
	readonly terminal: TerminalPresence;
}

export interface CatalogueDeps {
	readonly services: ClaudeCodeServices;
	readonly catalog: CatalogFeed;
}

export interface LiveDeps {
	readonly services: ClaudeCodeServices;
	readonly catalog: CatalogFeed;
	readonly store: SessionStore;
	readonly ownership: Ownership;
	readonly catalogue: CatalogueAccess;
	readonly mapping: MappingPort;
	readonly createDesk: AskDeskFactory;
	readonly images?: LiveImageCache;
}

/** The terminal watch is built before the store and the live sessions, so it reaches them through functions. */
export interface TerminalDeps {
	readonly services: ClaudeCodeServices;
	readonly catalog: CatalogFeed;
	readonly mapping: MappingPort;
	/**
	 * Sessions this bridge hosts, or ended and whose process may still run, and the CLIs its holders run: their register
	 * entries are its own.
	 */
	readonly hosted: Hosted;
	/** A terminal session's row changed (its process came, went, or changed status): the list is told. */
	readonly announce: (sessionId: SessionId) => void;
}
