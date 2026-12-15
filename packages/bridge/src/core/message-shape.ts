import { type JsonValue, MAX_CLIENT_MESSAGE_VALUES, MAX_JSON_DEPTH, MAX_LIST_ITEMS } from "../contract";

/**
 * How deep a legal client message nests: free JSON (`MAX_JSON_DEPTH` levels) sits three levels
 * down, at `interaction.answer`'s `answer.reply.editedInput`. A container this deep is refused.
 */
export const MAX_MESSAGE_DEPTH = MAX_JSON_DEPTH + 3;

/**
 * Why `message` cannot be a legal client message by its shape alone, or undefined. One walk that
 * stops at the first excess: more values than `MAX_CLIENT_MESSAGE_VALUES`, a list or object of more
 * than `MAX_LIST_ITEMS` entries (no list or map in `ClientMessage` holds more), or a container
 * `MAX_MESSAGE_DEPTH` deep. It runs before the schema, whose cost grows with every value it checks
 * and every issue it reports, so a refused message costs a bounded walk.
 */
export function shapeProblem(message: JsonValue): string | undefined {
	let values = 0;
	const visit = (value: JsonValue, depth: number): string | undefined => {
		values += 1;
		if (values > MAX_CLIENT_MESSAGE_VALUES) return `the message holds more than ${MAX_CLIENT_MESSAGE_VALUES} values`;
		if (value === null || typeof value !== "object") return undefined;
		if (depth >= MAX_MESSAGE_DEPTH) return `the message nests deeper than ${MAX_MESSAGE_DEPTH} levels`;
		if (Array.isArray(value)) {
			if (value.length > MAX_LIST_ITEMS) {
				return `a list holds ${value.length} entries; at most ${MAX_LIST_ITEMS}`;
			}
			for (let i = 0; i < value.length; i += 1) {
				const problem = visit(value[i]!, depth + 1);
				if (problem !== undefined) return problem;
			}
			return undefined;
		}
		let keys = 0;
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			keys += 1;
			if (keys > MAX_LIST_ITEMS) return `an object holds more than ${MAX_LIST_ITEMS} keys`;
			const problem = visit(value[key]!, depth + 1);
			if (problem !== undefined) return problem;
		}
		return undefined;
	};
	return visit(message, 0);
}
