/** One JSON file a usage store keeps, `0600`, replaced whole on each save; neither method throws. */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { z } from "zod";

export interface JsonFile<T> {
	/** What the file holds; undefined when it is missing or not what `schema` reads. */
	load(): T | undefined;
	save(value: T): void;
}

export function jsonFile<T>(path: string, schema: z.ZodType<T>, log: (message: string) => void): JsonFile<T> {
	return {
		load() {
			try {
				const parsed = schema.safeParse(JSON.parse(readFileSync(path, "utf8")));
				return parsed.success ? parsed.data : undefined;
			} catch {
				return undefined;
			}
		},
		save(value) {
			try {
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				const next = `${path}.next`;
				writeFileSync(next, JSON.stringify(value), { mode: 0o600 });
				renameSync(next, path);
			} catch (error) {
				log(`[usage] ${path} was not saved: ${String(error)}`);
			}
		},
	};
}
