/**
 * The production backend over `AnsweringAgy`, in a temp folder of its own (project, journals, agy's app data, void),
 * removed after each test.
 */

import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AntigravityBackendOptions, antigravityBackendOf } from "../../backends/antigravity/backend";
import type { AgyCli } from "../../backends/antigravity/install";
import type { CatalogEvent } from "../../contract";
import { fileLock } from "../../platform/file-lock";
import { fitImageBase64 } from "../../platform/image-fit";
import { journalsIn } from "../../server/json-lines-journal";
import type { AnsweringAgy } from "./answering-agy";

/** agy 1.5.24's `initialize` answer as far as the backend reads it. */
export const INIT_1_5_24 = {
	result: {
		protocolVersion: 1,
		agentCapabilities: {
			loadSession: true,
			sessionCapabilities: { list: {}, close: {}, fork: {}, resume: {} },
			_meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
		},
	},
};

export const SINK = { emit: () => undefined };
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export function tempRoot() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "broski-agy-backend-")));
	dirs.push(root);
	const cwd = join(root, "project");
	mkdirSync(cwd);
	return {
		root,
		cwd,
		journals: join(root, "antigravity"),
		appDataDir: join(root, "antigravity-cli"),
		presenceDir: join(root, "antigravity-cli", "presence"),
		voidDir: join(root, "void"),
	};
}

/** An `agy` that answers `--version` alone, as 1.5.24 does, for `status()`. */
export function versionOnlyAgy(root: string): AgyCli {
	const path = join(root, "agy");
	writeFileSync(path, "#!/bin/sh\necho 1.5.24\n", { mode: 0o755 });
	return { found: true, path };
}

export function makeBackend(
	paths: ReturnType<typeof tempRoot>,
	launch: AnsweringAgy["launch"],
	extra: Partial<Omit<AntigravityBackendOptions, "install">> & {
		readonly appendSystemPrompt?: string;
		readonly onCatalog?: (event: CatalogEvent) => void;
		readonly cli?: AgyCli;
	} = {},
) {
	const { appendSystemPrompt, onCatalog, cli = { found: false, reason: "test" }, ...rest } = extra;
	return antigravityBackendOf(
		{
			install: {
				cli,
				env: {},
				voidDir: paths.voidDir,
				appDataDir: paths.appDataDir,
				...(appendSystemPrompt !== undefined && { appendSystemPrompt }),
			},
			bridgeVersion: "0.0.0-test",
			fileLock,
			fitImage: fitImageBase64,
			journal: journalsIn(paths.journals, () => undefined),
			launch,
			log: () => undefined,
			...rest,
		},
		{ catalog: { emit: (event) => onCatalog?.(event) } },
	);
}
