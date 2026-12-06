package com.muzammil.broski.core

import androidx.compose.runtime.Immutable
import uniffi.broski_contract.BackendStatus
import uniffi.broski_core.ContractState
import uniffi.broski_core.LinkState
import uniffi.broski_core.MacDialog
import uniffi.broski_core.Machine
import uniffi.broski_core.MachineStatus
import uniffi.broski_core.capMux

/** An agent backend on a machine, and whether its CLI is installed there, once the bridge said. */
@Immutable
data class AgentInstall(val agent: Agent, val status: BackendStatus?) {
    val backend: String get() = agent.id
}

/** What the screens show of one paired machine. */
@Immutable
data class MachineState(
    val id: String,
    val name: String,
    val os: String?,
    val pairedAtMs: Long,
    val health: MachineHealth,
    val lastSeenMs: Long?,
    val bridgeVersion: String?,
    val agents: List<AgentInstall> = emptyList(),
    val macDialogs: List<MacDialog> = emptyList(),
    /** The Mac serves its own terminals over the link (the link agreed on `CAP_MUX`); known once connected. */
    val servesTerminals: Boolean = false,
    /** The link is up, whatever the bridge is doing. */
    val linkConnected: Boolean = false,
) {
    /** Its terminal hub can be reached now: the link is up and serves it. The bridge plays no part. */
    val terminalsReachable: Boolean get() = linkConnected && servesTerminals

    /** A new terminal opens on the hub where the Mac serves one, else by its bridge; whether it can now. */
    val opensTerminals: Boolean get() = if (servesTerminals) terminalsReachable else health.isOnline

    fun with(status: MachineStatus) = copy(
        linkConnected = status.link.state is LinkState.Connected,
        health = status.health(),
        lastSeenMs = status.link.lastSeenMs?.toLong() ?: lastSeenMs,
        bridgeVersion = (status.contract as? ContractState.Ready)?.bridgeVersion ?: bridgeVersion,
    )

    fun agent(backend: String): Agent = agents.firstOrNull { it.backend == backend }?.agent ?: Agent.known(backend)
}

/** Whether the link agreed on serving the Mac's own terminals; without it, "Update Broski on this Mac". */
fun Machine.servesTerminals(): Boolean = caps() and capMux() != 0u

/** [backend] as [machineId] describes it, or as its id alone says while that machine has not. */
fun List<MachineState>.agent(machineId: String, backend: String): Agent =
    firstOrNull { it.id == machineId }?.agent(backend) ?: Agent.known(backend)
