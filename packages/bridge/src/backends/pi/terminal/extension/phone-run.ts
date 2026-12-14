// Which run the phone's template or skill started, so the bridge gives that run's first user message, Pi's expansion of
// it, the phone's `clientRequestId`. Pi tells an extension neither which prompt starts a run nor that it dropped one
// this extension's `input` handler passed: a later `input` handler that handles it, or a model with no key, ends it
// with no run and no event (pi-coding-agent 1.10.0 `dist/core/agent-session.js:1772, 1795-1798`); a later handler may
// hold it for as long as it likes (`dist/core/extensions/runner.js:1216-1251`) or rewrite it (`:1233-1236`). So every
// prompt that passed this handler is kept, with what Pi makes of it (`prompt-expansion.ts`) and its images, until a
// run starts from it or Pi delivers it into a run. A prompt is told by its text and its images, the same at both: a
// run's prompt and images are what Pi made of them (`before_agent_start`), and a delivered message keeps the same bytes
// of each image whenever its text is still that prompt, since an image Pi drops, converts or resizes adds a hint to the
// text (`dist/core/agent-session.js:1967-1980`, `dist/utils/image-process.js:41-80`); only an image's MIME name may
// change without one (`image-process.js:6-29`), so images are compared by their data. A run is the phone's when its
// prompt and images are exactly what Pi makes of the phone's latest text, every kept prompt that would give the same is
// the phone's own, and no other prompt passed this handler after the phone's text and is still kept. A prompt of the
// terminal's that gives the same, dropped or still held, so leaves the run without an id: the link cannot tell whose
// run it is. So does a kept prompt of the terminal's whose expansion cannot be told (a template changed since Pi
// loaded it, `template-bodies.ts`): it could be any run's. The phone's own prompt never stands in the way, since a run
// it starts shows the phone's own message either way; one whose expansion cannot be told names no run and is not kept,
// so it holds nothing up. Identical texts expand alike, from the one body Pi loaded, whenever they are compared.
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
	BeforeAgentStartCustomEvent,
	BeforeAgentStartUserEvent,
	InputEvent,
} from "@earendil-works/pi-coding-agent";
import type { PromptMatch } from "./prompt-expansion";

/** Kept prompts; past it the oldest is forgotten. */
const MAX_KEPT = 16;

/**
 * Whether a run's prompt is what Pi made of a kept prompt's text; undefined when that cannot be told, which only a
 * prompt of the terminal's can be, since the phone's is kept only when its expansion is known.
 */
type Verdict = (prompt: string) => boolean | undefined;

interface Kept {
	readonly matches: Verdict;
	readonly images: readonly ImageContent[];
	/** The phone's `clientRequestId`, for a prompt the phone sent to start a run. */
	readonly phoneId?: string;
}

interface Pending {
	readonly id: string;
	readonly text: string;
	readonly matches: PromptMatch | undefined;
	seen: boolean;
}

type MatchOf = (text: string) => PromptMatch | undefined;

/** `matchOf(text)`, worked out once, when first asked, as Pi expands a prompt only after every `input` handler. */
function later(matchOf: MatchOf, text: string): Verdict {
	let worked = false;
	let match: PromptMatch | undefined;
	return (prompt) => {
		if (!worked) {
			match = matchOf(text);
			worked = true;
		}
		return match?.(prompt);
	};
}

type RunTrigger =
	| Pick<BeforeAgentStartUserEvent, "messageType" | "prompt" | "images">
	| Pick<BeforeAgentStartCustomEvent, "messageType">;

function sameImages(a: readonly ImageContent[], b: readonly ImageContent[]): boolean {
	return a.length === b.length && a.every((image, i) => image.data === b[i]?.data);
}

function told(kept: Kept, text: string, images: readonly ImageContent[]): boolean {
	return kept.matches(text) === true && sameImages(kept.images, images);
}

export class PhoneRun {
	private pending: Pending | undefined;
	private kept: Kept[] = [];
	/** The kept prompts that are not the phone's and passed after its latest text. */
	private others = new Set<Kept>();
	private named: string | undefined;
	/** A user message follows `before_agent_start` as the run's own, not as one Pi delivered into it. */
	private starting = false;

	constructor(private readonly matchOf: MatchOf) {}

	/** The phone sent `text`, which Pi expands, to the idle terminal. */
	sent(id: string, text: string): void {
		this.pending = { id, text, matches: this.matchOf(text), seen: false };
		this.others.clear();
	}

	/** A prompt passed this extension's `input` handler. */
	passed(event: Pick<InputEvent, "text" | "source" | "images">): void {
		const pending = this.pending;
		const images = event.images ?? [];
		if (pending && !pending.seen && event.source === "extension" && event.text === pending.text) {
			pending.seen = true;
			if (pending.matches) this.keep({ matches: pending.matches, images, phoneId: pending.id });
			return;
		}
		const kept: Kept = { matches: later(this.matchOf, event.text), images };
		this.keep(kept);
		if (pending) this.others.add(kept);
	}

	/** Pi starts a run (`before_agent_start`): from a user message, or from an extension's custom message. */
	runStarting(event: RunTrigger): void {
		this.named = undefined;
		this.starting = event.messageType === "user";
		if (event.messageType === "user") this.userRun(event.prompt, event.images ?? []);
		this.pending = undefined;
		this.others.clear();
	}

	/** A run from a user message: the phone's only when nothing kept but the phone's own could have given it. */
	private userRun(prompt: string, images: readonly ImageContent[]): void {
		const fitting = this.kept.filter((kept) => sameImages(kept.images, images));
		const same = fitting.filter((kept) => kept.matches(prompt) === true);
		const unsure = fitting.some((kept) => kept.matches(prompt) === undefined);
		const phone = same.find((kept) => kept.phoneId !== undefined && kept.phoneId === this.pending?.id);
		if (phone && !unsure && same.every((kept) => kept.phoneId !== undefined) && this.others.size === 0) {
			this.named = phone.phoneId;
		}
		this.forgetOne(same);
	}

	/** A user message Pi wrote (`message_end`): one it delivered into the run is a kept prompt no run will start from. */
	delivered(text: string, images: readonly ImageContent[]): void {
		if (this.starting) {
			this.starting = false;
			return;
		}
		this.forgetOne(this.kept.filter((kept) => told(kept, text, images)));
	}

	/** The phone's id for the run starting now (`agent_start`), told once. */
	take(): string | undefined {
		const named = this.named;
		this.named = undefined;
		return named;
	}

	reset(): void {
		this.pending = undefined;
		this.kept = [];
		this.others.clear();
		this.named = undefined;
		this.starting = false;
	}

	private keep(kept: Kept): void {
		this.kept.push(kept);
		if (this.kept.length > MAX_KEPT) this.kept.shift();
	}

	/**
	 * One of `same` was what the run started from, or what Pi delivered; which one, identical texts cannot tell. The
	 * phone's is forgotten first, so a prompt of the terminal's is kept as long as it might still start a run.
	 */
	private forgetOne(same: readonly Kept[]): void {
		const gone = same.findLast((kept) => kept.phoneId !== undefined) ?? same[0];
		if (gone === undefined) return;
		this.kept.splice(this.kept.indexOf(gone), 1);
		this.others.delete(gone);
	}
}
