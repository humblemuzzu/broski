package com.muzammil.broski.feature.notifications

import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.core.isOnline
import kotlinx.coroutines.flow.combine
import uniffi.broski_core.InboxState
import uniffi.broski_core.TerminalRow

/**
 * Takes an approval or question off the shade once its session stops waiting on the person, whether
 * they answered in the app or on the Mac; so too a terminal's ask once its agent stops waiting. Only
 * what the phone has just read from a reachable Mac counts: a stale row never clears an alert.
 */
class AnsweredAlerts(private val phone: PhoneSession, private val notifier: Notifier) {
    suspend fun run() {
        combine(phone.inboxRows, phone.inboxTerminals, phone.machines) { rows, terminals, machines ->
            val reachable = machines.filter { it.health.isOnline }.map { it.id }.toSet()
            rows.filter { !it.cached && it.machineId in reachable }.map { it.state to it.target } +
                terminals.filter { it.machineId in reachable }.map { it.state to it.target }
        }.collect { known ->
            notifier.cancelAnswered(
                waiting = known.filter { it.first == InboxState.NEEDS_YOU }.map { it.second }.toSet(),
                known = known.map { it.second }.toSet(),
            )
        }
    }
}

/** What a push about this terminal names, while it runs no conversation Broski knows. */
val TerminalRow.target: SessionTarget get() = SessionTarget(machineId, Alert.TERMINAL_BACKEND, terminal)
