import { z } from "zod";
import type { Journal, JournalOpener } from "../../../adapter-kit/ports";
import {
	MAX_TEXT_CHARS,
	type ModeSetting,
	NewSessionOptions,
	SessionId,
	type SessionOrigin,
	SessionParent,
} from "../../../contract";

const REMEMBERED = 10_000;
const KEPT_LINES = 3 * REMEMBERED;

const MadeLine = z.strictObject({
	sessionId: SessionId,
	at: z.number().finite(),
	options: NewSessionOptions,
	stored: z.literal(true).optional(),
	/** Created by `session/fork`: `agy` already persisted its inherited history even before its first prompt. */
	forked: z.literal(true).optional(),
	parent: SessionParent.optional(),
	firstPrompt: z.string().max(MAX_TEXT_CHARS).optional(),
	/** The first prompt is one agy lost in the session this one replaces, handed back and not sent in this one yet. */
	carried: z.literal(true).optional(),
	/** The session this one was made in place of, which is gone. */
	replaces: SessionId.optional(),
});

const DeletedLine = z.strictObject({
	sessionId: SessionId,
	deleted: z.literal(true),
});

const JournalLine = z.union([MadeLine, DeletedLine]);
type JournalLine = z.infer<typeof JournalLine>;
type MadeLine = z.infer<typeof MadeLine>;

export type MadeSession = Omit<MadeLine, "sessionId" | "replaces">;

export interface ChosenSettings {
	readonly modelId?: string;
	readonly thinking?: string;
	readonly modes: readonly ModeSetting[];
}

export class MadeSessions {
	private readonly made = new Map<string, MadeSession>();
	private readonly journal: Journal<JournalLine>;

	constructor(open: JournalOpener) {
		this.journal = open("sessions", JournalLine, KEPT_LINES);
		const lines = this.journal.load();
		for (const line of lines) this.apply(line);
		if (lines.length > this.made.size) {
			this.journal.rewrite([...this.made].map(([sessionId, session]) => ({ sessionId, ...session })));
		}
	}

	/** A session the bridge made now; one made in place of `replaces` takes over its first prompt, unsent. */
	note(
		sessionId: string,
		options: NewSessionOptions,
		at: number,
		replaces?: string,
		parent?: SessionParent,
		forked?: true,
	): void {
		const lost = replaces === undefined ? undefined : this.made.get(replaces)?.firstPrompt;
		this.write({
			sessionId,
			at,
			options,
			...(forked && { forked: true as const }),
			...(parent !== undefined && { parent }),
			...(lost !== undefined && { firstPrompt: lost, carried: true }),
			...(replaces !== undefined && { replaces }),
		});
	}

	/** The person sent `text` in the session: its first prompt, while agy has stored none of it. */
	prompted(sessionId: string, text: string, settings: ChosenSettings): void {
		const session = this.made.get(sessionId);
		if (session === undefined || session.stored || (session.firstPrompt !== undefined && !session.carried)) return;
		const { at, options, parent, forked } = session;
		this.write({
			sessionId,
			at,
			options: { ...settings, modes: [...settings.modes], cwd: options.cwd },
			...(forked && { forked: true as const }),
			...(parent !== undefined && { parent }),
			firstPrompt: text,
		});
	}

	/** agy listed these sessions: it has stored them, so nothing of theirs needs keeping beyond metadata. */
	stored(listed: Iterable<string>): void {
		for (const sessionId of listed) {
			const session = this.made.get(sessionId);
			if (session === undefined || session.stored) continue;
			this.write({
				sessionId,
				at: session.at,
				options: session.options,
				...(session.parent !== undefined && { parent: session.parent }),
				stored: true,
			});
		}
	}

	remove(sessionId: string): void {
		if (!this.made.has(sessionId)) return;
		this.write({ sessionId, deleted: true });
	}

	get(sessionId: string): MadeSession | undefined {
		return this.made.get(sessionId);
	}

	parent(sessionId: string): SessionParent | undefined {
		return this.made.get(sessionId)?.parent;
	}

	/** The sessions agy has not listed yet, oldest first. */
	unstored(): Array<readonly [string, MadeSession]> {
		return [...this.made].filter(([, session]) => session.stored !== true);
	}

	origin(sessionId: string): SessionOrigin {
		return this.made.has(sessionId) ? "broski" : "external";
	}

	private write(line: JournalLine): void {
		this.apply(line);
		this.journal.append(line);
	}

	private apply(line: JournalLine): void {
		if ("deleted" in line) {
			this.made.delete(line.sessionId);
			return;
		}
		const { sessionId, replaces, ...session } = line;
		if (replaces !== undefined) this.made.delete(replaces);
		this.made.delete(sessionId);
		this.made.set(sessionId, session);
		for (const oldest of this.made.keys()) {
			if (this.made.size <= REMEMBERED) break;
			this.made.delete(oldest);
		}
	}
}
