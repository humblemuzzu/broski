package com.muzammil.broski.feature.terminals

import androidx.compose.runtime.Immutable
import com.muzammil.broski.core.MachineState
import com.muzammil.broski.core.isOnline
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_mux_proto.MuxGroup
import uniffi.broski_mux_proto.MuxProvider
import uniffi.broski_mux_proto.MuxProviderState
import uniffi.broski_mux_proto.MuxTerminal

/** The terminals of one group (a space's tab, a session's window) under its path; [label] is null outside any group. */
@Immutable
data class TerminalCard(val key: String, val label: String?, val terminals: List<MuxTerminal>)

@Immutable
data class ProviderTerminals(val provider: MuxProvider, val cards: List<TerminalCard>)

/** What the Terminals tab shows of one Mac. */
@Immutable
data class MacTerminals(
    val machine: MachineState,
    /** `null` until the Mac first answered, and for a Mac that does not serve its terminals. */
    val snapshot: MuxSnapshot?,
    val providers: List<ProviderTerminals>,
    val previews: Map<String, String>,
) {
    /** Connected, but on a Broski too old to serve its terminals over the link. */
    val needsUpdate: Boolean get() = machine.health.isOnline && !machine.servesTerminals

    val count: Int get() = providers.sumOf { provider -> provider.cards.sumOf { it.terminals.size } }

    companion object {
        fun of(machine: MachineState, snapshot: MuxSnapshot?): MacTerminals {
            val answered = snapshot?.takeIf { it.live && machine.servesTerminals }
            return MacTerminals(
                machine = machine,
                snapshot = answered,
                providers = answered?.let(::providerTerminals).orEmpty(),
                previews = answered?.previews?.associate { it.terminal to it.text }.orEmpty(),
            )
        }
    }
}

/** A provider a new terminal can open in. */
@Immutable
data class NewTerminalChoice(val machineId: String, val machineName: String, val provider: MuxProvider)

@Immutable
data class TerminalsUiState(val macs: List<MacTerminals>) {
    val choices: List<NewTerminalChoice>
        get() = macs.flatMap { mac ->
            mac.snapshot?.providers.orEmpty()
                .filter { it.state == MuxProviderState.CONNECTED && it.enabled && it.caps.create }
                .map { NewTerminalChoice(mac.machine.id, mac.machine.name, it) }
        }

    /** Some Mac has not answered yet, and none has anything to list. */
    val loading: Boolean get() = macs.none { it.count > 0 } && macs.any { it.machine.servesTerminals && it.snapshot == null && it.machine.health.isOnline }

    val empty: Boolean get() = !loading && macs.none { it.count > 0 }
}

/**
 * The snapshot's terminals by provider, then by group, in the providers' and groups' own order,
 * terminals outside any group first. A terminal held by a close that can still be undone is left out:
 * it is gone for the person, and the Undo offers it back.
 */
fun providerTerminals(snapshot: MuxSnapshot): List<ProviderTerminals> {
    val groups = snapshot.groups.associateBy { it.id }
    return snapshot.providers.mapNotNull { provider ->
        val terminals = snapshot.terminals.filter { it.provider == provider.id && it.undoUntilMs == null }
        if (terminals.isEmpty()) return@mapNotNull null
        val cards = terminals
            .groupBy { terminal -> terminal.group?.takeIf(groups::containsKey) }
            .map { (group, members) ->
                val path = group?.let { pathOf(it, groups) }.orEmpty()
                path.map { it.order } to TerminalCard(group ?: provider.id, path.joinToString(" › ") { it.name }.ifEmpty { null }, members)
            }
            .sortedWith { a, b -> compareOrders(a.first, b.first) }
            .map { it.second }
        ProviderTerminals(provider, cards)
    }
}

/** The group and its parents, outermost first; a parent missing or a loop ends the walk. */
private fun pathOf(id: String, groups: Map<String, MuxGroup>): List<MuxGroup> {
    val path = mutableListOf<MuxGroup>()
    var next: MuxGroup? = groups[id]
    while (path.size < MAX_DEPTH) {
        val group = next ?: break
        if (path.any { it.id == group.id }) break
        path += group
        next = group.parent?.let(groups::get)
    }
    return path.reversed()
}

private fun compareOrders(a: List<UInt>, b: List<UInt>): Int {
    for (index in 0 until minOf(a.size, b.size)) {
        val compared = a[index].compareTo(b[index])
        if (compared != 0) return compared
    }
    return a.size.compareTo(b.size)
}

private const val MAX_DEPTH = 8
