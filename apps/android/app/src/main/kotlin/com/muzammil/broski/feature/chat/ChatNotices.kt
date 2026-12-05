package com.muzammil.broski.feature.chat

import uniffi.broski_contract.BackendExtension
import uniffi.broski_contract.ErrorCode
import uniffi.broski_contract.NoticeLevel
import uniffi.broski_contract.RateLimitStatus
import uniffi.broski_contract.RateLimitUpdate
import uniffi.broski_contract.RunOutcome
import uniffi.broski_core.SessionChange
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlin.math.roundToInt

/** What a change of the session says to the person as a notice card. */
data class NoticeText(val level: NoticeLevel, val text: String)

/** The notice a change raises, or `null`: the backend's notices and errors, and Claude Code's rate limit. */
fun noticeOf(change: SessionChange, clock: (Long) -> String = ::shortTime): NoticeText? = when (change) {
    is SessionChange.NoticeShown -> NoticeText(change.notice.level, change.notice.text)
    is SessionChange.ErrorShown -> NoticeText(NoticeLevel.ERROR, change.error.error.message)
    is SessionChange.OutcomeChanged -> signInFailure(change.outcome)?.let { NoticeText(NoticeLevel.ERROR, it) }
    is SessionChange.ExtensionReceived -> (change.extension as? BackendExtension.RateLimit)?.let { rateLimitNotice(it.v1, clock) }
    else -> null
}

/** A run that failed for its sign-in or terms: the agent's words say what to do and link where; the transcript keeps the rest. */
private fun signInFailure(outcome: RunOutcome?): String? =
    ((outcome as? RunOutcome.Error)?.v1?.error)?.takeIf { it.code == ErrorCode.AUTH && it.message.isNotEmpty() }?.message

/**
 * A rate limit worth saying, in the words the iOS chat uses: a warning, or a refusal with when it lifts, which extra
 * usage may carry past.
 */
private fun rateLimitNotice(update: RateLimitUpdate, clock: (Long) -> String): NoticeText? = when (update.status) {
    RateLimitStatus.REJECTED -> {
        val resets = update.resetsAt?.let(clock)
        if (update.usingOverage == true) {
            NoticeText(
                NoticeLevel.INFO,
                if (resets != null) "Usage limit reached. Extra usage is in use until it resets at $resets." else "Usage limit reached. Extra usage is in use.",
            )
        } else {
            NoticeText(NoticeLevel.WARNING, if (resets != null) "Usage limit reached. It resets at $resets." else "Usage limit reached.")
        }
    }
    RateLimitStatus.ALLOWED_WARNING -> {
        val used = update.usedPercent?.let { "${it.roundToInt()}% of" } ?: "Most of"
        NoticeText(NoticeLevel.INFO, "$used the usage limit is used.")
    }
    RateLimitStatus.ALLOWED, null -> null
}

private fun shortTime(millis: Long): String =
    DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()))
