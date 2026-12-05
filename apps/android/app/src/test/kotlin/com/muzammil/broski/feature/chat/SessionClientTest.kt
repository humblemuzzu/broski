package com.muzammil.broski.feature.chat

import com.muzammil.broski.feature.workspace.FakeBridge
import com.muzammil.broski.feature.workspace.rejected
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test
import uniffi.broski_contract.ActionAccepted
import uniffi.broski_contract.ActionResult
import uniffi.broski_contract.ClientMessage
import uniffi.broski_contract.RejectionCode
import uniffi.broski_contract.ServerMessage
import uniffi.broski_contract.SessionRef
import uniffi.broski_contract.TaskStopRequest
import uniffi.broski_contract.TaskStopResponse

/** The session's requests as they leave the phone, and their answers as the chat reads them. */
class SessionClientTest {
    private val session = SessionRef("claude-code", "s1")

    @Test
    fun aBackgroundTaskStopsByItsOwnRequestAndItsRefusalComesBackAsSaid() = runBlocking {
        var result: ActionResult = ActionResult.Accepted(ActionAccepted())
        val bridge = FakeBridge { ServerMessage.TaskStopResult(TaskStopResponse("", result)) }
        val client = SessionClient(bridge) { session }

        assertEquals(ActionResult.Accepted(ActionAccepted()), client.stopTask("t1"))
        assertEquals(listOf<ClientMessage>(ClientMessage.TaskStop(TaskStopRequest("", session, "t1"))), bridge.requests)

        result = ActionResult.Rejected(rejected(RejectionCode.NOT_FOUND, "no background task t1"))
        val refused = client.stopTask("t1") as ActionResult.Rejected
        assertEquals("no background task t1", refused.v1.rejection.message)
    }
}
