package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import uniffi.broski_core.ClientException
import uniffi.broski_core.Machine
import uniffi.broski_core.MuxSnapshot
import uniffi.broski_core.MuxWorkspace

/** One call on the machine's terminals, through a workspace that lives only for it (it shares the machine's subscription). */
suspend fun <T> Machine.onTerminals(call: suspend (MuxWorkspace) -> T): Answer<T> {
    val workspace = try {
        watchTerminals()
    } catch (error: ClientException) {
        return Answer.Failed(WorkspaceFailure.of(error))
    }
    return try {
        Answer.Done(call(workspace))
    } catch (error: ClientException) {
        Answer.Failed(WorkspaceFailure.of(error))
    } finally {
        workspace.stop()
        workspace.close()
    }
}

/** The state once the machine answered, past the empty one a new subscription starts from; `null` if the workspace ended first. */
suspend fun MuxWorkspace.answered(): MuxSnapshot? {
    var snapshot = snapshot()
    while (!snapshot.live) snapshot = nextChange() ?: return null
    return snapshot
}
