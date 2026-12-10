/**
 * What agy offers, read only to answer a read the person asked for, never on a timer. The models, each with its own
 * thinking levels, and the modes are the account's and the `agy` binary's, not a folder's: one catalog probe
 * (`probe.ts`) reads them, kept until the binary changes (its file stamp), a hosted session sees agy offer others
 * (`invalidate`) or a read finds them `KEEP_MS` old. The commands are a folder's (its workspace skills): those that
 * probe's session was offered in the folder it ran in, else a commands probe's in the folder asked, kept as long, or
 * until a hosted session there is announced others (`announced`). Callers asking while a probe runs share it; a failed
 * probe is not kept, nor is a wait in which agy announced no commands, which reads nothing and is answered as a failure.
 * Each probe, and each session the live front opens or loads, also says whether agy is signed in, which `status()`
 * reports and never finds out itself, and the name of the plan agy says the account is on, which the Usage tab shows.
 */

import { isRecord } from "../../../adapter-kit/bounded-json";
import { phoneName } from "../../../adapter-kit/phone-text";
import type { CommandSummary, ModeAxis, ModelSummary } from "../../../contract";
import { AUTH_REQUIRED } from "../acp/frames";
import type { RpcFailure, RpcResult } from "../acp/rpc";
import { commandSummaries } from "./commands";
import { modelSummaries } from "./models";
import { modeAxes } from "./modes";
import { type CatalogProbes, COMMANDS_MS, type CommandFacts, type ProbeFacts, type SessionFacts } from "./probe";

export interface Offered {
	readonly models: readonly ModelSummary[];
	readonly modes: readonly ModeAxis[];
}

export type SignIn =
	| { readonly kind: "unknown" }
	| { readonly kind: "signed_in"; readonly plan?: string }
	| { readonly kind: "signed_out"; readonly text: string }
	| { readonly kind: "failed"; readonly text: string };

interface Kept<T> {
	/** The binary's stamp when it was read. */
	readonly stamp: string;
	/** When the read started. */
	readonly at: number;
	readonly read: Promise<RpcResult<T>>;
}

type Commands = readonly CommandSummary[];

/**
 * What agy offers changes otherwise only as the person changes its config, their plan or a folder's skills, none of
 * which the bridge hears of: an hour bounds how late a read sees that, at one probe an hour for a person reading all day.
 */
const KEEP_MS = 60 * 60_000;
const REMEMBERED_CWDS = 64;

export class AgyCatalogs {
	private offers: Kept<Offered> | undefined;
	private readonly folders = new Map<string, Kept<Commands>>();
	private signIn: SignIn = { kind: "unknown" };

	constructor(
		private readonly probes: CatalogProbes,
		/** Where a catalog without a project is probed. */
		private readonly voidDir: string,
		/** The `agy` binary's file stamp: another one is another `agy`, which may offer otherwise. */
		private readonly stamp: () => Promise<string>,
		private readonly now: () => number,
		/** Told the plan's name each time a probe reads it. */
		private readonly planSeen: (plan: string) => void,
	) {}

	async offered(cwd: string | undefined): Promise<RpcResult<Offered>> {
		const stamp = await this.stamp();
		const kept = this.fresh(this.offers, stamp) ? this.offers : this.probe(cwd ?? this.voidDir, stamp).offers;
		return kept.read;
	}

	async commands(cwd: string | undefined): Promise<RpcResult<Commands>> {
		const directory = cwd ?? this.voidDir;
		const stamp = await this.stamp();
		const known = this.folders.get(directory);
		if (this.fresh(known, stamp)) return known.read;
		if (!this.fresh(this.offers, stamp)) return this.probe(directory, stamp).commands.read;
		const read = this.probes.commands(directory).then((probed) => {
			this.note(signInOf(probed));
			return commandsOf(probed);
		});
		return this.keepCommands(directory, this.kept(stamp, read)).read;
	}

	/** Drops the models and modes: a hosted session saw agy offer others. */
	invalidate(): void {
		this.offers = undefined;
	}

	/** The commands agy announced to a hosted session in `cwd`, which a new session there is offered too. */
	async announced(cwd: string | undefined, commands: Commands): Promise<void> {
		const stamp = await this.stamp();
		this.keepCommands(cwd ?? this.voidDir, this.kept(stamp, Promise.resolve({ ok: true, result: commands })));
	}

	lastSignIn(): SignIn {
		return this.signIn;
	}

	/**
	 * The live front's answer to a `session/new` or `session/load`: its plan, or its `auth_required`. Any other failure
	 * is the session's, and says nothing of the sign-in.
	 */
	frontAnswered(opened: RpcResult<{ readonly _meta?: Readonly<Record<string, unknown>> }>): void {
		const signIn = signInOf(opened.ok ? { ok: true, result: { meta: opened.result._meta } } : opened);
		if (signIn.kind === "signed_in" || signIn.kind === "signed_out") this.note(signIn);
	}

	private note(signIn: SignIn): void {
		this.signIn = signIn;
		if (signIn.kind === "signed_in" && signIn.plan !== undefined) this.planSeen(signIn.plan);
	}

	/** One catalog probe in `directory`: the models and modes, and that folder's commands. */
	private probe(directory: string, stamp: string): { offers: Kept<Offered>; commands: Kept<Commands> } {
		const probed = this.probes.catalog(directory).then((read) => {
			this.note(signInOf(read));
			return read;
		});
		const offers = this.kept(
			stamp,
			probed.then((read): RpcResult<Offered> => (read.ok ? { ok: true, result: offeredOf(read.result) } : read)),
		);
		this.offers = offers;
		void offers.read.then((read) => {
			if (!read.ok && this.offers === offers) this.offers = undefined;
		});
		return { offers, commands: this.keepCommands(directory, this.kept(stamp, probed.then(commandsOf))) };
	}

	private kept<T>(stamp: string, read: Promise<RpcResult<T>>): Kept<T> {
		return { stamp, at: this.now(), read };
	}

	private fresh<T>(kept: Kept<T> | undefined, stamp: string): kept is Kept<T> {
		return kept !== undefined && kept.stamp === stamp && this.now() - kept.at < KEEP_MS;
	}

	private keepCommands(directory: string, kept: Kept<Commands>): Kept<Commands> {
		this.folders.delete(directory);
		this.folders.set(directory, kept);
		for (const oldest of this.folders.keys()) {
			if (this.folders.size <= REMEMBERED_CWDS) break;
			this.folders.delete(oldest);
		}
		void kept.read.then((read) => {
			if (!read.ok && this.folders.get(directory) === kept) this.folders.delete(directory);
		});
		return kept;
	}
}

function offeredOf(facts: ProbeFacts): Offered {
	return { models: modelSummaries(facts), modes: modeAxes(facts.options) };
}

function commandsOf(probed: RpcResult<CommandFacts>): RpcResult<Commands> {
	if (!probed.ok) return probed;
	const { commands } = probed.result;
	return commands === undefined
		? { ok: false, failure: { message: `agy announced no commands within ${COMMANDS_MS / 1_000} s` } }
		: { ok: true, result: commandSummaries(commands) };
}

/** `_meta.antigravity.tier` is the plan of the account agy runs on (`{name, id, upgradeUri}`), and comes only with a sign-in. */
export function signInOf(probed: RpcResult<SessionFacts>): SignIn {
	if (!probed.ok) {
		const { failure } = probed;
		return isAuthFailure(failure)
			? { kind: "signed_out", text: failure.message }
			: { kind: "failed", text: failure.message };
	}
	const antigravity = probed.result.meta?.antigravity;
	const tier = isRecord(antigravity) ? antigravity.tier : undefined;
	if (tier === undefined || tier === null) return { kind: "unknown" };
	const name = isRecord(tier) && typeof tier.name === "string" ? phoneName(tier.name) : "";
	return name === "" ? { kind: "signed_in" } : { kind: "signed_in", plan: name };
}

/** Words of a sign-in error; "author" and "authority" are not. */
const AUTH_WORDS = /\b(?:auth(?:enticat\w*|ori[sz]\w*|ed|ing)?|unauthenticated|unauthori[sz]ed)\b/i;

function isAuthFailure(failure: RpcFailure): boolean {
	return failure.code === AUTH_REQUIRED || (failure.code !== undefined && AUTH_WORDS.test(failure.message));
}
