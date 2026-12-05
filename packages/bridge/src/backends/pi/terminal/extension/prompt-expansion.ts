// What Pi makes of a template or skill the phone sends, so the run it starts is told by its prompt: Pi expands a skill
// command into a `<skill>` block and a template into its body with the arguments put in, after every `input` handler
// (pi-coding-agent 1.8.0 `dist/core/agent-session.js:1779-1785, 1850-1874`, `dist/core/prompt-templates.js:268-282`). A
// skill's block is read with Pi's own `parseSkillBlock`, so its match needs no file. Pi exports no template expansion,
// so it is computed here from the body Pi loaded for the template `getCommands` names (`template-bodies.ts`), with Pi's
// argument parsing and substitution copied (`prompt-templates.js:11-100`, the same from 1.5.1 to 1.8.0). A template
// whose body cannot be told, and anything else this cannot work out, answers that it cannot tell, never a wrong match.
import { type ExtensionAPI, parseSkillBlock } from "@earendil-works/pi-coding-agent";
import type { TemplateBodies } from "./template-bodies";

/**
 * Whether a run's prompt (`before_agent_start`), or a message Pi delivered, is what Pi made of a prompt's text;
 * undefined when that cannot be told.
 */
export type PromptMatch = (prompt: string) => boolean | undefined;

const UNKNOWN: PromptMatch = () => undefined;

export function promptMatch(pi: ExtensionAPI, text: string, bodies: TemplateBodies): PromptMatch {
	try {
		return text.startsWith("/skill:") ? skillMatch(pi, text) : templateMatch(pi, text, bodies);
	} catch {
		return UNKNOWN;
	}
}

/** `_expandSkillCommand`: the skill's block, then the arguments, or the text as it was for a skill Pi has not. */
function skillMatch(pi: ExtensionAPI, text: string): PromptMatch {
	const space = text.indexOf(" ");
	const name = space === -1 ? text.slice(7) : text.slice(7, space);
	const args = space === -1 ? undefined : text.slice(space + 1).trim() || undefined;
	if (!pi.getCommands().some((command) => command.source === "skill" && command.name === `skill:${name}`)) {
		return (prompt) => prompt === text;
	}
	return (prompt) => {
		const block = parseSkillBlock(prompt);
		return prompt === text || (block?.name === name && block.userMessage === args);
	};
}

/** `expandPromptTemplate`: the first template of the name, its body with the arguments put in. */
function templateMatch(pi: ExtensionAPI, text: string, bodies: TemplateBodies): PromptMatch {
	const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
	if (!match) return (prompt) => prompt === text;
	const template = pi.getCommands().find((command) => command.source === "prompt" && command.name === match[1]);
	if (!template) return (prompt) => prompt === text;
	const body = bodies.body(template.sourceInfo.path);
	if (body === undefined) return UNKNOWN;
	const expanded = substituteArgs(body, parseCommandArgs(match[2] ?? ""));
	return (prompt) => prompt === expanded;
}

/** Pi's `parseCommandArgs`: shell-like words; a quote opens only a word, and one left open is text. */
function parseCommandArgs(argsString: string): string[] {
	const args: string[] = [];
	let current = "";
	let hasToken = false;
	let inQuote: string | null = null;
	let quoteStart = 0;
	for (let i = 0; i < argsString.length; i++) {
		const char = argsString[i] ?? "";
		if (inQuote) {
			if (char === "\\" && argsString[i + 1] === inQuote) {
				current += inQuote;
				i++;
			} else if (char === inQuote) inQuote = null;
			else current += char;
		} else if ((char === '"' || char === "'") && !hasToken) {
			inQuote = char;
			quoteStart = i;
			hasToken = true;
		} else if (/\s/.test(char)) {
			if (hasToken) {
				args.push(current);
				current = "";
				hasToken = false;
			}
		} else {
			current += char;
			hasToken = true;
		}
		if (inQuote && i === argsString.length - 1) {
			inQuote = null;
			current = argsString[quoteStart] ?? "";
			i = quoteStart;
		}
	}
	if (hasToken) args.push(current);
	return args;
}

/** Pi's `substituteArgs`: `$1`, `$@`, `$ARGUMENTS`, `${N:-default}`, `${@:N}`, `${@:N:L}`, none of them recursive. */
function substituteArgs(content: string, args: readonly string[]): string {
	const allArgs = args.join(" ");
	return content.replace(
		/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
		(
			_match: string,
			defaultTarget?: string,
			defaultValue?: string,
			sliceStart?: string,
			sliceLength?: string,
			simple?: string,
		) => {
			if (defaultTarget) {
				const value =
					defaultTarget === "@" || defaultTarget === "ARGUMENTS"
						? allArgs
						: args[Number.parseInt(defaultTarget, 10) - 1];
				return value ? value : (defaultValue ?? "");
			}
			if (sliceStart) {
				const start = Math.max(0, Number.parseInt(sliceStart, 10) - 1);
				if (sliceLength) return args.slice(start, start + Number.parseInt(sliceLength, 10)).join(" ");
				return args.slice(start).join(" ");
			}
			if (simple === "ARGUMENTS" || simple === "@") return allArgs;
			return args[Number.parseInt(simple ?? "", 10) - 1] ?? "";
		},
	);
}
