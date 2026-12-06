package com.muzammil.broski.core

import uniffi.broski_core.TerminalRow
import uniffi.broski_mux_proto.MuxTerminal

/** The programs of the agents Broski knows, as a terminal names what runs in it. */
private val AgentPrograms = mapOf(
    "claude" to BackendIds.CLAUDE_CODE,
    "claude-code" to BackendIds.CLAUDE_CODE,
    "pi" to BackendIds.PI,
    "agy" to BackendIds.ANTIGRAVITY,
    "antigravity" to BackendIds.ANTIGRAVITY,
)

/**
 * The agent a terminal runs, drawn as the inbox draws it: a known agent by its program, any other
 * that reports its status (OSC 7501) by its own name; a terminal whose program reports nothing, such
 * as a shell, runs none.
 */
fun terminalAgent(terminal: MuxTerminal): Agent? = terminalAgent(terminal.status?.app, terminal.agent, reports = terminal.status != null)

/** A terminal the inbox lists always reports a status. */
fun terminalAgent(row: TerminalRow): Agent? = terminalAgent(row.status.app, row.agent, reports = true)

private fun terminalAgent(app: String?, program: String?, reports: Boolean): Agent? {
    val name = (app ?: program)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    AgentPrograms[name]?.let { return Agent.known(it) }
    return if (reports) Agent.known(name) else null
}
