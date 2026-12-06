package com.muzammil.broski.feature.terminals

import com.muzammil.broski.core.Agent
import com.muzammil.broski.core.BackendIds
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
fun terminalAgent(terminal: MuxTerminal): Agent? {
    val status = terminal.status
    val name = (status?.app ?: terminal.agent)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    AgentPrograms[name]?.let { return Agent.known(it) }
    return if (status != null) Agent.known(name) else null
}
