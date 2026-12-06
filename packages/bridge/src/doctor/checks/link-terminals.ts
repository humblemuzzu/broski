import type { CheckResult } from "../types";

type Provider = { name: string; state: string; terminals: number; detail: string | null };

/**
 * By the kind before an id's `:`, so `rex:default` reads "Rex" and `herdr-core:work` "herdr-core (work)"; a kind
 * not named here (herdr-core, tmux) reads as itself.
 */
const PROVIDER_NAMES: Record<string, string> = {
	broski: "Broski terminals",
	rex: "Rex",
};

const STATE_WORDS: Record<string, string> = {
	connected: "connected",
	not_running: "not running",
	disabled: "switched off",
	error: "in error",
};

/** What the daemon's terminal hub (`mux` in the control socket's status) says of each terminal provider. */
export function terminalsCheck(status: Record<string, unknown>): CheckResult {
	const base = { id: "link_terminals", category: "connectivity" } as const;
	const mux = status.mux;
	if (typeof mux !== "object" || mux === null) {
		return {
			...base,
			status: "warning",
			message: "The daemon has no terminal hub: it predates shared terminals, so the phone opens no terminal here",
			fix: "Run `broski update`, then `broski restart`",
		};
	}
	const providers = readProviders((mux as Record<string, unknown>).providers);
	const details = providers.map(describe);
	const failing = providers.filter((provider) => provider.state === "error");
	if (failing.length > 0) {
		return {
			...base,
			status: "warning",
			message: failing
				.map((provider) => `${provider.name} is in error${provider.detail ? `: ${provider.detail}` : ""}`)
				.join("; "),
			fix: "Fix what it says, then check `broski-link status`; or switch it off under Machines on the phone",
			details,
		};
	}
	const connected = providers.filter((provider) => provider.state === "connected");
	if (connected.length === 0) {
		return {
			...base,
			status: "warning",
			message: "No terminal provider is connected, so the phone opens no terminal here",
			fix: "Switch Broski terminals on under Machines on the phone, or start herdr-core, Rex or tmux",
			details,
		};
	}
	return {
		...base,
		status: "ok",
		message: `Terminals connected: ${connected.map((provider) => `${provider.name} (${provider.terminals} open)`).join(", ")}`,
		details,
	};
}

function readProviders(value: unknown): Provider[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry: unknown): Provider[] => {
		if (typeof entry !== "object" || entry === null) return [];
		const { id, state, terminals, detail } = entry as Record<string, unknown>;
		if (typeof id !== "string" || typeof state !== "string") return [];
		return [
			{
				name: providerName(id),
				state,
				terminals: typeof terminals === "number" ? terminals : 0,
				detail: typeof detail === "string" ? detail : null,
			},
		];
	});
}

function providerName(id: string): string {
	const [kind = id, instance] = id.split(":", 2);
	const name = PROVIDER_NAMES[kind] ?? kind;
	return instance && instance !== "default" ? `${name} (${instance})` : name;
}

function describe(provider: Provider): string {
	const state = STATE_WORDS[provider.state] ?? provider.state;
	if (provider.state === "connected") return `${provider.name}: ${state}, ${provider.terminals} open`;
	return provider.detail ? `${provider.name}: ${state} (${provider.detail})` : `${provider.name}: ${state}`;
}
