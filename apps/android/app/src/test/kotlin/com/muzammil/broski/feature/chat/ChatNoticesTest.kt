package com.muzammil.broski.feature.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import uniffi.broski_contract.BackendExtension
import uniffi.broski_contract.ErrorCode
import uniffi.broski_contract.ErrorInfo
import uniffi.broski_contract.NoticeEvent
import uniffi.broski_contract.NoticeLevel
import uniffi.broski_contract.RateLimitStatus
import uniffi.broski_contract.RateLimitUpdate
import uniffi.broski_contract.RunErrored
import uniffi.broski_contract.RunOutcome
import uniffi.broski_core.SessionChange

/** The notice cards a session's changes raise: the same words as the iOS chat. */
class ChatNoticesTest {
    private fun limit(status: RateLimitStatus?, usedPercent: Double? = null, resetsAt: Long? = null, usingOverage: Boolean? = null) =
        SessionChange.ExtensionReceived(
            BackendExtension.RateLimit(RateLimitUpdate("five_hour", status, usedPercent, resetsAt, usingOverage, null)),
        )

    private fun said(change: SessionChange) = noticeOf(change) { "4:05 PM" }

    @Test
    fun aRunThatFailedForItsSignInIsACardInTheAgentsWordsAndAnyOtherFailureIsLeftToTheTranscript() {
        val words = "Accept the updated Consumer Terms at https://claude.ai/legal/accept, then try again."
        val failed = { code: ErrorCode -> SessionChange.OutcomeChanged(RunOutcome.Error(RunErrored(ErrorInfo(code, words)))) }
        assertEquals(NoticeText(NoticeLevel.ERROR, words), said(failed(ErrorCode.AUTH)))
        assertNull(said(failed(ErrorCode.NETWORK)))
    }

    @Test
    fun aRefusedRequestSaysWhenTheLimitLiftsOrThatItWasReached() {
        assertEquals(NoticeText(NoticeLevel.WARNING, "Usage limit reached. It resets at 4:05 PM."), said(limit(RateLimitStatus.REJECTED, resetsAt = 1_000)))
        assertEquals(NoticeText(NoticeLevel.WARNING, "Usage limit reached."), said(limit(RateLimitStatus.REJECTED)))
    }

    @Test
    fun aRefusedWindowThatExtraUsageCarriesPastSaysSo() {
        assertEquals(
            NoticeText(NoticeLevel.INFO, "Usage limit reached. Extra usage is in use until it resets at 4:05 PM."),
            said(limit(RateLimitStatus.REJECTED, resetsAt = 1_000, usingOverage = true)),
        )
        assertEquals(NoticeText(NoticeLevel.INFO, "Usage limit reached. Extra usage is in use."), said(limit(RateLimitStatus.REJECTED, usingOverage = true)))
    }

    @Test
    fun aWarningSaysHowMuchIsUsedWhenItIsKnown() {
        assertEquals(NoticeText(NoticeLevel.INFO, "82% of the usage limit is used."), said(limit(RateLimitStatus.ALLOWED_WARNING, usedPercent = 81.6)))
        assertEquals(NoticeText(NoticeLevel.INFO, "Most of the usage limit is used."), said(limit(RateLimitStatus.ALLOWED_WARNING)))
    }

    @Test
    fun aLimitThatIsNoConcernSaysNothing() {
        assertNull(said(limit(RateLimitStatus.ALLOWED, usedPercent = 10.0)))
        assertNull(said(limit(null)))
    }

    @Test
    fun theBackendsOwnNoticesGoThroughAsTheyAre() {
        assertEquals(NoticeText(NoticeLevel.INFO, "Halfway there."), said(SessionChange.NoticeShown(NoticeEvent(NoticeLevel.INFO, "Halfway there."))))
    }
}
