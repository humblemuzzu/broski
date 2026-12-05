/**
 * How far a Claude Agent SDK release has moved from the pinned one, before anyone bumps the pin.
 *
 *   bun scripts/cc-drift.ts [version] [--cli <path>]
 *
 * Packs `@anthropic-ai/claude-agent-sdk@<version>` (default `latest`) into a temp dir, typechecks `src/` against its
 * `sdk.d.ts`, and lists what changed between the installed `sdk.d.ts` and that one: exported declarations, the
 * members of every union type (`SDKMessage`, `SDKStartupFailureReason`, `HookEvent`, …), every `subtype` literal (the
 * system frames and control requests) and the methods of `Query`. `--cli` also runs the real-CLI suites against
 * that `claude` binary (`BROSKI_TEST_CLAUDE_CLI`). Exits 1 when the typecheck or a suite fails or anything tracked
 * changed, so a scheduled run says so the week a release lands.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BRIDGE = resolve(import.meta.dir, "..");
const PACKAGE = "@anthropic-ai/claude-agent-sdk";
const INSTALLED = join(BRIDGE, "node_modules", PACKAGE);
const CLI_SUITES = [
	"src/__tests__/claude-code/spike",
	"src/__tests__/claude-code/live",
	"src/__tests__/claude-code/asks",
	"src/__tests__/claude-code/terminal",
	"src/__tests__/claude-code/integration",
	"src/__tests__/claude-code/catalogue/real_catalogue.test.ts",
];

interface Surface {
	readonly declarations: ReadonlySet<string>;
	readonly unions: ReadonlyMap<string, ReadonlySet<string>>;
	readonly subtypes: ReadonlySet<string>;
	readonly queryMethods: ReadonlySet<string>;
}

function args(argv: readonly string[]): { version: string; cli: string | undefined } {
	const cliAt = argv.indexOf("--cli");
	const cli = cliAt >= 0 ? argv[cliAt + 1] : undefined;
	const rest = argv.filter((_, i) => cliAt < 0 || (i !== cliAt && i !== cliAt + 1));
	return { version: rest[0] ?? "latest", cli };
}

function run(command: string[], cwd: string, env?: Record<string, string>): { ok: boolean; out: string } {
	const result = Bun.spawnSync(command, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
	return { ok: result.exitCode === 0, out: `${result.stdout.toString()}${result.stderr.toString()}`.trim() };
}

function fetchRelease(version: string, root: string): string {
	const packed = run(["npm", "pack", `${PACKAGE}@${version}`, "--pack-destination", root], root);
	const tarball = readdirSync(root).find((name) => name.endsWith(".tgz"));
	if (!packed.ok || tarball === undefined) throw new Error(`npm pack failed:\n${packed.out}`);
	const untar = run(["tar", "xzf", join(root, tarball), "-C", root], root);
	if (!untar.ok) throw new Error(`tar failed:\n${untar.out}`);
	return join(root, "package");
}

function blockOf(text: string, header: RegExp): string {
	const start = text.search(header);
	if (start < 0) return "";
	let depth = 0;
	for (let i = text.indexOf("{", start); i < text.length; i++) {
		if (text[i] === "{") depth++;
		if (text[i] === "}" && --depth === 0) return text.slice(start, i + 1);
	}
	return "";
}

function surfaceOf(dts: string): Surface {
	const declarations = new Set(
		[...dts.matchAll(/^export declare (?:function|const|type|interface|class) (\w+)/gm)].map((m) => m[1] ?? ""),
	);
	const unions = new Map<string, Set<string>>();
	for (const m of dts.matchAll(/^(?:export )?declare type (\w+) = ([^;{}()]+);/gm)) {
		const members = (m[2] ?? "")
			.split("|")
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		if (members.length > 1) unions.set(m[1] ?? "", new Set(members));
	}
	const subtypes = new Set([...dts.matchAll(/subtype: '([^']+)'/g)].map((m) => m[1] ?? ""));
	const query = blockOf(dts, /^export declare interface Query\b/m);
	const queryMethods = new Set([...query.matchAll(/^ {4}(\w+)\(/gm)].map((m) => m[1] ?? ""));
	return { declarations, unions, subtypes, queryMethods };
}

function setDiff(label: string, before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
	const added = [...after].filter((x) => !before.has(x));
	const removed = [...before].filter((x) => !after.has(x));
	return [...added.map((x) => `+ ${label}: ${x}`), ...removed.map((x) => `- ${label}: ${x}`)];
}

function surfaceDiff(before: Surface, after: Surface): string[] {
	const lines = [
		...setDiff("declaration", before.declarations, after.declarations),
		...setDiff("subtype", before.subtypes, after.subtypes),
		...setDiff("Query method", before.queryMethods, after.queryMethods),
	];
	for (const [name, members] of after.unions) {
		const old = before.unions.get(name);
		if (old !== undefined) lines.push(...setDiff(name, old, members));
	}
	return lines;
}

function typecheck(root: string, release: string): { ok: boolean; out: string } {
	symlinkSync(join(BRIDGE, "node_modules"), join(root, "node_modules"));
	const config = {
		extends: join(BRIDGE, "tsconfig.json"),
		compilerOptions: { paths: { [PACKAGE]: [join(release, "sdk.d.ts")] } },
		include: [join(BRIDGE, "src/**/*.ts")],
	};
	writeFileSync(join(root, "tsconfig.json"), JSON.stringify(config));
	return run([join(BRIDGE, "node_modules/.bin/tsc"), "-p", join(root, "tsconfig.json")], BRIDGE);
}

function versionOf(dir: string): { version: string; claudeCodeVersion: string } {
	return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
}

function report(release: string, root: string): boolean {
	const pinned = versionOf(INSTALLED);
	const next = versionOf(release);
	console.log(
		`pinned ${pinned.version} (CLI ${pinned.claudeCodeVersion}) → ${next.version} (CLI ${next.claudeCodeVersion})`,
	);
	const changes = surfaceDiff(
		surfaceOf(readFileSync(join(INSTALLED, "sdk.d.ts"), "utf8")),
		surfaceOf(readFileSync(join(release, "sdk.d.ts"), "utf8")),
	);
	console.log(
		changes.length === 0 ? "\nsdk.d.ts: nothing tracked changed" : `\nsdk.d.ts changes:\n${changes.join("\n")}`,
	);
	const checked = typecheck(root, release);
	console.log(checked.ok ? "\ntypecheck against it: clean" : `\ntypecheck against it failed:\n${checked.out}`);
	return checked.ok && changes.length === 0;
}

function suites(cli: string): boolean {
	console.log(`\nreal-CLI suites against ${cli}`);
	const result = Bun.spawnSync(["bun", "test", ...CLI_SUITES], {
		cwd: BRIDGE,
		env: { ...process.env, BROSKI_TEST_CLAUDE_CLI: cli },
		stdout: "inherit",
		stderr: "inherit",
	});
	return result.exitCode === 0;
}

const { version, cli } = args(process.argv.slice(2));
const root = mkdtempSync(join(tmpdir(), "broski-cc-drift-"));
let clean = false;
try {
	clean = report(fetchRelease(version, root), root);
	if (cli !== undefined) clean = suites(cli) && clean;
} finally {
	rmSync(root, { recursive: true, force: true });
}
process.exit(clean ? 0 : 1);
