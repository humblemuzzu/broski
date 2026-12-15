/**
 * File and directory search by name within a project, for `fs.search`. The tree is listed with ripgrep when
 * it is installed (it honours ignore files), else by walking it, and the listing is cached briefly.
 */

import { readdir } from "node:fs/promises";
import { dirname, join, parse as parsePath } from "node:path";
import ignore from "ignore";
import { findBinary } from "../../platform";
import { getCachedProject, setCachedProject } from "./file-search-cache";

// =============================================================================
// Types
// =============================================================================

export type FileSearchResult = string[];

export type FileSearchOptions = {
	query: string;
	cwd: string;
	limit?: number;
	includeDirs?: boolean;
};

// =============================================================================
// Configuration
// =============================================================================

const DEFAULT_LIMIT = 50;
const MAX_SCAN_TIME_MS = 5000; // 5 seconds max for initial scan
/** A home directory holds millions of files; a listing past this many is a partial one, like a slow scan's. */
const MAX_SCANNED_FILES = 200_000;

// Files/directories to always exclude
const EXCLUDE_PATTERNS = [
	".git",
	".DS_Store",
	"node_modules",
	".next",
	".nuxt",
	"dist",
	"build",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	"venv",
	".venv",
	"env",
	".env",
	"*.pyc",
	"*.pyo",
	".idea",
	".vscode",
	"*.log",
];

// =============================================================================
// File Scanning
// =============================================================================

const EXCLUDE_SET = new Set(EXCLUDE_PATTERNS);

/**
 * Get files using ripgrep (fast, respects .gitignore)
 */
async function* scanWithRipgrep(rg: string, cwd: string): AsyncGenerator<string> {
	// Security: do not follow symlinks (prevents scanning outside the allowed base via symlink escapes).
	const proc = Bun.spawn([rg, "--files", "--hidden", "--glob=!.git/*"], {
		cwd,
		stdout: "pipe",
		stderr: "ignore",
	});

	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;

			buffer += decoder.decode(value, { stream: true });
			let start = 0;
			for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n", start)) {
				const end = nl > start && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
				if (end > start) yield buffer.slice(start, end);
				start = nl + 1;
			}
			buffer = start === 0 ? buffer : buffer.slice(start);
		}

		if (buffer) yield buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
	} finally {
		// A scan stopped early leaves ripgrep blocked on a full pipe; it is stopped rather than waited for.
		proc.kill();
		reader.releaseLock();
		await proc.exited;
	}
}

async function loadIgnoreRules(cwd: string) {
	let ig = ignore();
	try {
		const gitignoreFile = Bun.file(join(cwd, ".gitignore"));
		if (await gitignoreFile.exists()) ig = ig.add(await gitignoreFile.text());
		const ignoreFile = Bun.file(join(cwd, ".ignore"));
		if (await ignoreFile.exists()) ig = ig.add(await ignoreFile.text());
	} catch {
		// Ignore errors reading ignore files
	}
	return ig.add(EXCLUDE_PATTERNS);
}

/**
 * Get files using Bun's filesystem (fallback, slower)
 */
async function* scanWithBunFs(
	cwd: string,
	relativePath = "",
	rules?: ReturnType<typeof ignore>,
): AsyncGenerator<string> {
	const ig = rules ?? (await loadIgnoreRules(cwd));
	const fullPath = relativePath ? join(cwd, relativePath) : cwd;

	try {
		const entries = await readdir(fullPath, { withFileTypes: true });

		for (const entry of entries) {
			if (entry.name.startsWith(".") && entry.name !== ".") continue;

			const entryRelPath = relativePath ? join(relativePath, entry.name) : entry.name;
			const isDir = entry.isDirectory();

			if (ig.ignores(isDir ? `${entryRelPath}/` : entryRelPath)) continue;

			if (isDir) {
				if (!EXCLUDE_SET.has(entry.name)) yield* scanWithBunFs(cwd, entryRelPath, ig);
			} else {
				yield entryRelPath;
			}
		}
	} catch {
		// Ignore errors reading directories
	}
}

/**
 * Scan project directory and build file/dir lists
 */
async function scanProject(cwd: string): Promise<{ files: string[]; dirs: string[] }> {
	// Check if at filesystem root (don't scan)
	const parsed = parsePath(cwd);
	if (cwd === parsed.root) {
		console.log("[file-search] Refusing to scan filesystem root");
		return { files: [], dirs: [] };
	}

	const files: string[] = [];
	const dirsSet = new Set<string>();

	const rg = findBinary("rg");
	const scanner = rg ? scanWithRipgrep(rg, cwd) : scanWithBunFs(cwd);

	const startTime = Date.now();

	for await (const file of scanner) {
		files.push(file);

		// Extract directory paths from file path
		let current = file;
		while (true) {
			const dir = dirname(current);
			if (dir === "." || dir === current) break;
			if (dirsSet.has(dir)) break;
			dirsSet.add(dir);
			current = dir;
		}

		if (Date.now() - startTime > MAX_SCAN_TIME_MS || files.length >= MAX_SCANNED_FILES) break;
	}

	const dirs = Array.from(dirsSet).map((d) => `${d}/`);

	return { files, dirs };
}

// =============================================================================
// Fuzzy Search
// =============================================================================

function isWordBoundaryChar(code: number): boolean {
	// '/', '_', '-', '.'
	return code === 47 || code === 95 || code === 45 || code === 46;
}

/**
 * Simple fuzzy score - how well does lowerQuery match target?
 * Higher score = better match
 */
function fuzzyScore(lowerQuery: string, target: string): number {
	const lowerTarget = target.toLowerCase();

	if (lowerTarget.startsWith(lowerQuery)) {
		return 1000 + (100 - target.length);
	}

	const idx = lowerTarget.indexOf(lowerQuery);
	if (idx !== -1) {
		const isWordBoundary = idx === 0 || isWordBoundaryChar(lowerTarget.charCodeAt(idx - 1));
		return 500 + (isWordBoundary ? 100 : 0) + (100 - target.length);
	}

	let score = 0;
	let targetIdx = 0;
	let consecutive = 0;

	for (let q = 0; q < lowerQuery.length; q += 1) {
		const foundIdx = lowerTarget.indexOf(lowerQuery[q]!, targetIdx);
		if (foundIdx === -1) return -1;

		if (foundIdx === targetIdx) {
			consecutive += 1;
			score += consecutive * 2;
		} else {
			consecutive = 0;
		}

		if (foundIdx === 0 || isWordBoundaryChar(lowerTarget.charCodeAt(foundIdx - 1))) {
			score += 10;
		}

		score += 1;
		targetIdx = foundIdx + 1;
	}

	score += Math.max(0, 50 - target.length);
	return score;
}

function topFuzzyMatches(lists: readonly (readonly string[])[], query: string, limit: number): string[] {
	if (limit <= 0) return [];
	if (!query) {
		const out: string[] = [];
		for (const list of lists) {
			for (let i = 0; i < list.length && out.length < limit; i += 1) out.push(list[i]!);
			if (out.length >= limit) break;
		}
		return out;
	}

	const lowerQuery = query.toLowerCase();
	const scored: Array<{ item: string; score: number }> = [];
	for (const list of lists) {
		for (let i = 0; i < list.length; i += 1) {
			const item = list[i]!;
			const score = fuzzyScore(lowerQuery, item);
			if (score >= 0) scored.push({ item, score });
		}
	}
	scored.sort((a, b) => b.score - a.score);
	const count = Math.min(limit, scored.length);
	const out = new Array<string>(count);
	for (let i = 0; i < count; i += 1) out[i] = scored[i]!.item;
	return out;
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Files and directories under `cwd` whose path relative to it matches `query`, best match first; a directory
 * ends with `/`. `cwd` is a directory that has passed the path policy.
 */
export async function searchFilesAndDirs(options: FileSearchOptions): Promise<FileSearchResult> {
	const { query, cwd } = options;
	const limit = options.limit ?? DEFAULT_LIMIT;
	let cached = getCachedProject(cwd);
	if (!cached) {
		const { files, dirs } = await scanProject(cwd);
		setCachedProject(cwd, files, dirs);
		cached = { files, dirs, fetchedAt: Date.now() };
	}
	const lists = options.includeDirs === false ? [cached.files] : [cached.files, cached.dirs];
	return topFuzzyMatches(lists, query, limit);
}
