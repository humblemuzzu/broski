/**
 * The files of `./extension/` as text. Bun puts a text import into a compiled binary, where the files themselves are
 * not on disk. TypeScript types such an import as the module, not as the text Bun makes of it, so the text is taken from
 * the namespace's `default` and checked to be a string.
 */

import * as askSource from "./extension/ask.ts" with { type: "text" };
import * as commandsSource from "./extension/commands.ts" with { type: "text" };
import * as dialogsSource from "./extension/dialogs.ts" with { type: "text" };
import * as indexSource from "./extension/index.ts" with { type: "text" };
import * as linkSource from "./extension/link.ts" with { type: "text" };
import * as phoneNoteSource from "./extension/phone-note.ts" with { type: "text" };
import * as phoneRunSource from "./extension/phone-run.ts" with { type: "text" };
import * as projectionSource from "./extension/projection.ts" with { type: "text" };
import * as promptExpansionSource from "./extension/prompt-expansion.ts" with { type: "text" };
import * as templateBodiesSource from "./extension/template-bodies.ts" with { type: "text" };

export interface ExtensionFile {
	readonly name: string;
	readonly content: string;
}

function text(name: string, embedded: object): ExtensionFile {
	const source: unknown = Reflect.get(embedded, "default");
	if (typeof source !== "string") throw new Error(`${name} was not embedded as text`);
	return { name, content: source };
}

/** In the order they are written: the entry point last, so Pi never loads a new one beside old parts. */
export const EXTENSION_FILES: readonly ExtensionFile[] = [
	text("projection.ts", projectionSource),
	text("dialogs.ts", dialogsSource),
	text("template-bodies.ts", templateBodiesSource),
	text("prompt-expansion.ts", promptExpansionSource),
	text("phone-run.ts", phoneRunSource),
	text("commands.ts", commandsSource),
	text("link.ts", linkSource),
	text("phone-note.ts", phoneNoteSource),
	text("ask.ts", askSource),
	text("index.ts", indexSource),
];
