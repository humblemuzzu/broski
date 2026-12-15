package com.muzammil.broski.core

import android.util.Log
import com.muzammil.broski.core.vault.Vault
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import uniffi.broski_contract.BackendDescriptor
import uniffi.broski_contract.BackendStatus
import uniffi.broski_contract.PermissionOption
import uniffi.broski_contract.SessionRef
import uniffi.broski_core.AnswerOutcome
import uniffi.broski_core.ClientException
import uniffi.broski_core.InboxRow
import uniffi.broski_core.InboxState
import uniffi.broski_core.KeptSession
import uniffi.broski_core.Machine
import uniffi.broski_core.MachineEvent
import uniffi.broski_core.Phone
import uniffi.broski_core.TerminalRow

/**
 * The running phone: one [Phone] for the process, its machines and its inbox, each read by one
 * loop in [scope] for as long as it lives. Screens observe the flows and call the actions; nothing
 * here belongs to a screen.
 */
class PhoneSession internal constructor(
    private val phone: Phone,
    private val vault: Vault,
    private val scope: CoroutineScope,
    started: List<Machine>,
    unreadableRecords: Set<String>,
) {
    private val inbox = phone.inbox()
    private val handles = ConcurrentHashMap<String, Machine>()
    private val watchers = ConcurrentHashMap<String, Job>()
    private val lanRoutes = ConcurrentHashMap<String, List<String>>()

    private val rows = MutableStateFlow(inbox.rows())
    private val terminalRows = MutableStateFlow<List<TerminalRow>>(emptyList())
    private val more = MutableStateFlow(false)
    private val machineStates = MutableStateFlow<List<MachineState>>(emptyList())
    private val unreadable = MutableStateFlow(unreadableRecords)
    private val catalog = MutableSharedFlow<CatalogChange>(extraBufferCapacity = 16, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    private val delivered = MutableSharedFlow<DeliveredDraft>(extraBufferCapacity = 8, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /** Chat drafts their terminal has now sent (`draftDelivered`), for a chat still open to let go of. */
    val deliveredDrafts: SharedFlow<DeliveredDraft> = delivered.asSharedFlow()

    /** Needs you, working, done, idle; newest first within each, as the core orders them. */
    val inboxRows: StateFlow<List<InboxRow>> = rows.asStateFlow()

    /**
     * The Macs' terminals whose agent reports a status and runs no conversation the bridge knows, in
     * the rows' order; never cached, so empty until each Mac's terminals answer.
     */
    val inboxTerminals: StateFlow<List<TerminalRow>> = terminalRows.asStateFlow()

    /** The state of every inbox row, sessions and terminals alike: what the tab bar counts. */
    val inboxStates: StateFlow<List<InboxState>> = combine(rows, terminalRows) { sessions, terminals ->
        sessions.map { it.state } + terminals.map { it.state }
    }.stateIn(scope, SharingStarted.Eagerly, emptyList())

    /** Older sessions are still to load: [loadMore] reads the next page as the person nears the end. */
    val inboxHasMore: StateFlow<Boolean> = more.asStateFlow()

    /** Every paired machine, oldest pairing first. */
    val machines: StateFlow<List<MachineState>> = machineStates.asStateFlow()

    /** Stored pairings that no longer open; the person can only forget them. */
    val unreadableMachines: StateFlow<Set<String>> = unreadable.asStateFlow()

    /** A machine's catalog changed (models, commands, modes, or its backends): what a screen read of it is out of date. */
    val catalogChanges: SharedFlow<CatalogChange> = catalog.asSharedFlow()

    /** Sessions the inbox lists right below Needs you. */
    val pinned: StateFlow<Set<SessionKey>> = marked(SessionMark.Pinned)

    /** Sessions whose pushes this phone does not post. */
    val muted: StateFlow<Set<SessionKey>> = marked(SessionMark.Muted)

    init {
        started.forEach(::watch)
        scope.launch { readInbox() }
        scope.launch {
            pinned.collect { keys ->
                inbox.keep(keys.map { KeptSession(it.machineId, SessionRef(it.backend, it.sessionId)) })
            }
        }
    }

    /** The machine to open views, terminals and lists on, or to send requests to. */
    fun machine(id: String): Machine? = handles[id]

    /** Pairs from a scanned or pasted `broski://pair` link and stores the new record at once. */
    suspend fun pair(offer: String): String {
        val machine = phone.pair(offer)
        val id = machine.id()
        watchers.remove(id)?.cancelAndJoin()
        vault.saveRecord(id, machine.record().use { it.toBytes() })
        watch(machine)
        return id
    }

    /**
     * Ends the pairing here and on the machine, and deletes its record. The watcher and every read
     * it started are over before the record goes, so none can store it again. The handle is not
     * closed: a screen may still hold it, `Phone.forget` already ended the machine, and the
     * binding releases the handle when it is collected.
     */
    suspend fun forget(id: String) {
        watchers.remove(id)?.cancelAndJoin()
        handles.remove(id)
        phone.forget(id)
        machineStates.update { list -> list.filterNot { it.id == id } }
        unreadable.update { it - id }
        vault.deleteRecord(id)
        vault.deleteScreenCredentials(id)
        vault.deleteDrafts(id)
        vault.unmark { it.machineId == id }
    }

    suspend fun screenCredentials(machineId: String): Pair<String, String>? = vault.screenCredentials(machineId)

    suspend fun saveScreenCredentials(machineId: String, username: String, password: String) {
        try {
            vault.saveScreenCredentials(machineId, username, password)
        } catch (error: IOException) {
            Log.e(TAG, "screen credentials could not be stored", error)
        }
    }

    suspend fun deleteScreenCredentials(machineId: String) {
        try {
            vault.deleteScreenCredentials(machineId)
        } catch (error: IOException) {
            Log.e(TAG, "screen credentials could not be removed", error)
        }
    }

    fun setMarked(mark: SessionMark, session: SessionKey, marked: Boolean) = editMarks { vault.mark(mark) { if (marked) it + session else it - session } }

    /** The session is gone from its machine: nothing keeps it pinned or muted. */
    fun sessionDeleted(session: SessionKey) = editMarks { vault.unmark { it == session } }

    /** What the person had typed in a session's composer and not sent, if anything. */
    suspend fun draft(machineId: String, session: SessionRef): String? = try {
        vault.draft(draftName(machineId, session), legacyDraftName(machineId, session))
    } catch (error: IOException) {
        Log.e(TAG, "a draft could not be read", error)
        null
    }

    /** Keeps [text] as the session's draft, past the chat and the process; blank forgets it. */
    fun saveDraft(machineId: String, session: SessionRef, text: String) {
        scope.launch {
            try {
                vault.saveDraft(draftName(machineId, session), text, legacyDraftName(machineId, session))
            } catch (error: IOException) {
                Log.e(TAG, "a draft could not be stored", error)
            }
        }
    }

    /**
     * The terminal running [session]'s conversation sent [text], a message its chat kept as its draft
     * while the terminal would not take it: the draft goes, in an open chat and in the store, unless the
     * person has written something else there since.
     */
    fun draftDelivered(machineId: String, session: SessionRef, text: String) {
        delivered.tryEmit(DeliveredDraft(machineId, session, text))
        scope.launch {
            if (draft(machineId, session)?.trim() == text.trim()) saveDraft(machineId, session, "")
        }
    }

    /** @throws ClientException.NotSent when the link would not take the request. */
    fun restartBridge(id: String) {
        handles[id]?.restartBridge()
    }

    /** The person opened or left the session: it is not done again until something happens. */
    fun markSeen(machineId: String, session: SessionRef) = inbox.markSeen(machineId, session)

    fun markAllSeen() = inbox.markAllSeen()

    /** The person wants the settled session back in Done until they open it again. */
    fun markUnread(machineId: String, session: SessionRef) = inbox.markUnread(machineId, session)

    suspend fun refresh() = inbox.refresh()

    /** The next page of older sessions; returns once it is in. */
    suspend fun loadMore() = inbox.loadMore()

    /** Searches every Mac's sessions as well as the rows loaded; an empty query ends the search. */
    fun searchInbox(query: String) = inbox.search(query)

    /**
     * The person tapped Approve or Deny on a row: answers its pending ask with [option], which must
     * be that ask's own `allow` or `deny`.
     *
     * @throws ClientException when the answer could not be sent.
     */
    suspend fun answer(row: InboxRow, option: PermissionOption): AnswerOutcome {
        val pending = requireNotNull(row.pending) { "a row with nothing to answer" }
        return inbox.answer(row.machineId, row.session, pending.interactionId, option.id)
    }

    /** `host:port` routes NSD found for `machineId`, newest first. */
    fun lanDiscovered(machineId: String, routes: List<String>) {
        lanRoutes[machineId] = routes
        handles[machineId]?.lanDiscovered(routes)
    }

    fun pause() = phone.pause()

    fun resume() = phone.resume()

    fun networkChanged() = phone.networkChanged()

    private fun watch(machine: Machine) {
        val id = machine.id()
        handles[id] = machine
        lanRoutes[id]?.let(machine::lanDiscovered)
        watchers[id] = scope.launch {
            try {
                val initial = withContext(Dispatchers.IO) {
                    val loaded = machine.record().use { record ->
                        MachineState(
                            id = id,
                            name = MachineName.display(record.name()),
                            os = record.os(),
                            pairedAtMs = record.pairedAtMs().toLong(),
                            health = MachineHealth.Connecting,
                            lastSeenMs = null,
                            bridgeVersion = null,
                            macDialogs = machine.macDialogs(),
                            servesTerminals = machine.servesTerminals(),
                        )
                    }
                    loaded.with(machine.status())
                }
                machineStates.update { list ->
                    (list.filterNot { it.id == id } + initial).sortedBy { it.pairedAtMs }
                }
                readEvents(machine)
            } finally {
                watchers.remove(id)
            }
        }
    }

    private suspend fun readEvents(machine: Machine) = coroutineScope {
        val id = machine.id()
        while (true) {
            when (val event = machine.nextEvent() ?: break) {
                is MachineEvent.StatusChanged -> updateMachine(id) { it.with(event.status).copy(servesTerminals = machine.servesTerminals()) }
                MachineEvent.RecordChanged -> persistRecord(machine)
                is MachineEvent.BackendsChanged -> {
                    catalog.tryEmit(CatalogChange(id, null))
                    launch { readAgents(machine, event.backends) }
                }
                is MachineEvent.BackendStatusChanged -> setAgent(id, event.backend, event.status)
                is MachineEvent.CatalogInvalidated -> catalog.tryEmit(CatalogChange(id, event.backend))
                is MachineEvent.MacDialogsChanged -> updateMachine(id) { it.copy(macDialogs = event.dialogs) }
            }
        }
        updateMachine(id) { it.with(machine.status()) }
    }

    private suspend fun readInbox() {
        while (true) {
            val update = inbox.nextChange()
            rows.value = update.rows
            terminalRows.value = update.terminals
            more.value = update.hasMore
            try {
                update.seen?.let { vault.saveSeen(it) }
                update.cache?.let { vault.saveInboxCache(it) }
            } catch (error: IOException) {
                Log.e(TAG, "the inbox's state could not be stored", error)
            }
        }
    }

    private fun marked(mark: SessionMark): StateFlow<Set<SessionKey>> = vault.marked(mark)
        .catch { error ->
            if (error !is IOException) throw error
            Log.e(TAG, "the sessions marked $mark could not be read", error)
        }
        .stateIn(scope, SharingStarted.Eagerly, emptySet())

    private fun editMarks(edit: suspend () -> Unit) {
        scope.launch {
            try {
                edit()
            } catch (error: IOException) {
                Log.e(TAG, "a session's marks could not be stored", error)
            }
        }
    }

    private suspend fun persistRecord(machine: Machine) {
        try {
            vault.saveRecord(machine.id(), machine.record().use { it.toBytes() })
        } catch (error: IOException) {
            Log.e(TAG, "a machine's changed record could not be stored", error)
        }
    }

    private suspend fun readAgents(machine: Machine, backends: List<BackendDescriptor>) {
        val id = machine.id()
        updateMachine(id) { state ->
            state.copy(
                agents = backends.map { backend ->
                    AgentInstall(Agent.of(backend), state.agents.firstOrNull { it.backend == backend.id }?.status)
                },
            )
        }
        for (backend in backends) {
            try {
                setAgent(id, backend.id, machine.backendStatus(backend.id))
            } catch (error: ClientException) {
                Log.i(TAG, "the status of ${backend.id} on $id is not known: ${error.message}")
            }
        }
    }

    private fun setAgent(id: String, backend: String, status: BackendStatus) = updateMachine(id) { state ->
        state.copy(agents = state.agents.map { if (it.backend == backend) it.copy(status = status) else it })
    }

    private fun updateMachine(id: String, change: (MachineState) -> MachineState) {
        machineStates.update { list -> list.map { if (it.id == id) change(it) else it } }
    }

    private companion object {
        const val TAG = "PhoneSession"

        fun draftName(machineId: String, session: SessionRef) = "$machineId/${session.backend}/${session.sessionId}"

        /** Where builds that spelled the backend by its enum name kept the session's draft. */
        fun legacyDraftName(machineId: String, session: SessionRef) =
            BackendIds.legacyName(session.backend)?.let { "$machineId/$it/${session.sessionId}" }
    }
}

/** [backend]'s catalog on a machine changed; `null` when the machine's list of backends did. */
data class CatalogChange(val machineId: String, val backend: String?)

/** A chat's message that the terminal running its conversation sent from its own screen. */
data class DeliveredDraft(val machineId: String, val session: SessionRef, val text: String)
