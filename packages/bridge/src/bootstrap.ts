/**
 * Bootstrap entry point for compiled Broski binaries.
 *
 * Creates required sidecar files BEFORE importing anything that needs them.
 * Dynamic import() at the bottom is critical — static imports would be hoisted
 * and evaluated before our bootstrap code runs.
 *
 * What this extracts: libbroski_pty.dylib, the native PTY library for terminal sessions. It is rewritten
 * whenever the bytes on disk differ from the embedded ones, because an in-place upgrade leaves the previous
 * release's library behind and the compiled loader refuses a sidecar whose sha256 does not match.
 */

import { dirname } from "node:path";
import { HOLDER_SUBCOMMAND as CC_HOLDER_SUBCOMMAND } from "./backends/claude-code/holder/protocol";
import { HOLDER_SUBCOMMAND as PI_HOLDER_SUBCOMMAND } from "./backends/pi/holder/protocol";
import { MCP_RELAY_SUBCOMMAND } from "./mcp/relay-names";
import { extractPtySidecar } from "./workspace/pty/sidecar-embed";

const binDir = dirname(process.execPath);

// Extract the embedded PTY library
// The build script replaces EMBEDDED_PTY_LIB_B64 with the actual base64 content.
// If the placeholder is still present (dev mode), skip extraction.
const EMBEDDED_PTY_LIB_B64 = "%%EMBEDDED_PTY_LIB_BASE64_PLACEHOLDER%%";

// A holder (`adapter-kit/holder/`) or an MCP relay (`mcp/stdio-relay.ts`) opens no terminal, and a holder may run long
// after an upgrade replaced the library.
const SUBCOMMANDS_WITHOUT_PTY = new Set([PI_HOLDER_SUBCOMMAND, CC_HOLDER_SUBCOMMAND, MCP_RELAY_SUBCOMMAND]);
if (!EMBEDDED_PTY_LIB_B64.includes("PLACEHOLDER") && !SUBCOMMANDS_WITHOUT_PTY.has(process.argv[2] ?? "")) {
	extractPtySidecar({ binDir, embeddedBase64: EMBEDDED_PTY_LIB_B64 });
}

// Now safe to load the real entry point
await import("./index");
