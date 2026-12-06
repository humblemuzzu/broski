package com.muzammil.broski.feature.notifications

import com.muzammil.broski.core.MachineName
import com.muzammil.broski.core.SessionKey
import uniffi.broski_core.PushNotification

/** The channels the app posts on, one per kind of news, each turned up or down by the person in Settings. */
enum class Channel(val id: String) {
    NeedsYou("needs_you"),
    Done("done"),
    Failed("failed"),
    MachineOffline("machine_offline"),
    LiveStatus("live_status"),
}

/** A session on a machine, as a notification refers to it: what a tap opens and a decision names. */
data class SessionTarget(val machineId: String, val backend: String, val sessionId: String) {
    val key: SessionKey get() = SessionKey(machineId, backend, sessionId)

    companion object {
        /**
         * The session a push's tag (`Alert.tag`) names. Machine ids, backend ids and request ids hold no `/`; a session id
         * may, as a terminal's id does (`herdr-core:default/t1`), so it is whatever lies between them.
         */
        fun ofTag(tag: String): SessionTarget? {
            val parts = tag.split('/', limit = 3)
            if (parts.size != 3) return null
            val session = parts[2].substringBeforeLast('/', missingDelimiterValue = "")
            return SessionTarget(parts[0], parts[1], session).takeIf { session.isNotEmpty() }
        }
    }
}

/** A Mac terminal, as its agent's pushes name it (`terminal`). */
data class TerminalTarget(val machineId: String, val terminal: String)

/** The chat and the Mac terminal on screen, whose notifications stay quiet. */
data class OnScreen(val session: SessionTarget?, val terminal: TerminalTarget?) {
    /** [alert] is about what the person is looking at: its session, or the terminal its agent runs in. */
    fun shows(alert: Alert): Boolean =
        (alert.session != null && alert.session == session) || (alert.terminalTarget != null && alert.terminalTarget == terminal)
}

/**
 * One notification to post, before any words are looked up. A push about a session is tagged by
 * the request it asks about (else the session), so a newer push about the same thing replaces the
 * older; pushes about one session share its group. It shows the time it reached this phone, not the
 * Mac's `at`: the two clocks differ, and Android drops a notification dated over two weeks back.
 */
data class Alert(
    val tag: String,
    val channel: Channel,
    val title: String,
    val text: String,
    /** The Mac's name under the title; `null` while only one Mac is paired, which needs no naming. */
    val machineName: String?,
    val session: SessionTarget?,
    /** The pending request Allow and Deny answer: only for an approval that names one. */
    val request: String?,
    /** Machine to open in Remote Screen when tapping a macOS system-dialog notification. */
    val screenMachineId: String? = null,
    /** The Mac terminal a terminal's push is about, whether or not it runs a conversation Broski knows. */
    val terminal: String? = null,
) {
    val group: String get() = session?.let { "${it.machineId}/${it.backend}/${it.sessionId}" } ?: tag

    /**
     * The terminal a tap opens: one running no conversation Broski knows, which its push names as the
     * session of the backend `terminal`. A linked terminal's push names its conversation, and opens the chat.
     */
    val opensTerminal: String? get() = terminal?.takeIf { session?.backend == TERMINAL_BACKEND }

    /** The Mac terminal the push is about, linked to a conversation or not. */
    val terminalTarget: TerminalTarget? get() = terminal?.let { id -> session?.let { TerminalTarget(it.machineId, id) } }

    /** About a session the person muted; a machine's own alerts are never muted with its sessions. */
    fun mutedBy(muted: Set<SessionKey>): Boolean = session?.key in muted

    companion object {
        /** What a terminal's push names as its backend while the terminal runs no conversation Broski knows. */
        const val TERMINAL_BACKEND = "terminal"

        /** The notification a push about `push.request` (else the session's last run) lives in; a failure takes a finish's place. */
        fun tag(machineId: String, kind: PushKind, push: PushNotification): String =
            "$machineId/${push.backend}/${push.session}/${push.request ?: if (kind == PushKind.Failed) PushKind.Done.wire else kind.wire}"

        fun of(machineId: String, kind: PushKind, push: PushNotification, namesMachine: Boolean = true): Alert {
            if (push.kind == "mac_dialog") {
                return Alert(
                    tag = "$machineId/mac_dialog",
                    channel = Channel.NeedsYou,
                    title = push.title,
                    text = push.body,
                    machineName = MachineName.display(push.machine).takeIf { namesMachine },
                    session = null,
                    request = null,
                    screenMachineId = machineId,
                )
            }
            val session = SessionTarget(machineId, push.backend, push.session)
            return Alert(
                tag = tag(machineId, kind, push),
                channel = checkNotNull(kind.channel) { "a ${kind.wire} push is no alert" },
                title = push.title,
                text = push.body,
                machineName = MachineName.display(push.machine).takeIf { namesMachine },
                session = session,
                request = push.request.takeIf { kind == PushKind.Approval },
                terminal = push.terminal,
            )
        }
    }
}
