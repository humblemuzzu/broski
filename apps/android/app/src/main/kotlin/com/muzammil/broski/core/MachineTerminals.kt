package com.muzammil.broski.core

import android.util.Log
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxSnapshot

/**
 * The terminals of every paired Mac that serves them, for a screen that lists them: one workspace per
 * Mac, open only while [watch] runs (while the screen is shown), so nothing is subscribed and no
 * preview is read for a screen nobody sees. The last state of each Mac stays for the next time.
 */
class MachineTerminals(private val phone: PhoneSession, private val previews: Boolean) {
    private val snapshots = MutableStateFlow<Map<String, MuxSnapshot>>(emptyMap())

    /** Each Mac's terminals by its id, as its workspace last reported them. */
    val state: StateFlow<Map<String, MuxSnapshot>> = snapshots.asStateFlow()

    /** Follows the Macs as they connect with the capability, pair and go, until cancelled. */
    suspend fun watch() = coroutineScope {
        val followed = mutableMapOf<String, Job>()
        phone.machines
            .map { machines -> machines.filter { it.servesTerminals }.map { it.id }.toSet() }
            .distinctUntilChanged()
            .collect { serving ->
                (followed.keys - serving).forEach { id ->
                    followed.remove(id)?.cancel()
                    snapshots.update { it - id }
                }
                (serving - followed.keys).forEach { id ->
                    phone.machine(id)?.let { machine -> followed[id] = launch { follow(id, machine) } }
                }
            }
    }

    private suspend fun follow(id: String, machine: Machine) {
        val workspace = try {
            machine.watchTerminals()
        } catch (error: ClientException) {
            Log.i(TAG, "the terminals of $id cannot be watched", error)
            return
        }
        try {
            workspace.setPreviews(previews)
            var snapshot: MuxSnapshot? = workspace.snapshot()
            while (snapshot != null) {
                val next = snapshot
                snapshots.update { it + (id to next) }
                snapshot = workspace.nextChange()
            }
        } finally {
            workspace.stop()
            workspace.close()
        }
    }

    private companion object {
        const val TAG = "MachineTerminals"
    }
}
