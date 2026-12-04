package com.muzammil.broski.feature.chat

import android.net.Uri
import androidx.lifecycle.viewModelScope
import com.muzammil.broski.feature.chat.composer.ImageAttachments
import com.muzammil.broski.feature.chat.composer.Outgoing
import com.muzammil.broski.feature.chat.composer.Picked
import com.muzammil.broski.feature.chat.transcript.PendingSend
import com.muzammil.broski.feature.images.ImageTarget
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import uniffi.broski_contract.ActionResult
import uniffi.broski_contract.InteractionAnswer
import uniffi.broski_contract.InteractionReply
import uniffi.broski_contract.NewSessionResult
import uniffi.broski_contract.PromptDisposition
import uniffi.broski_contract.PromptMode
import uniffi.broski_contract.PromptResult
import uniffi.broski_contract.Rejection
import uniffi.broski_contract.RejectionCode
import uniffi.broski_core.ClientException

/** How an answer the person gave ended: on its way, taken, or too late. */
enum class AnswerState { Sending, Stale }

/**
 * What the person does in a chat, each one request: send, stop, answer, the composer's settings and
 * the session's own actions. Each sends exactly what was tapped; a refusal or a failure is said
 * through the view model's events and nothing is retried on the person's behalf.
 */
class ChatActions(
    private val model: ChatViewModel,
    private val images: ImageAttachments,
    private val events: MutableSharedFlow<ChatEvent>,
) {
    private val scope get() = model.viewModelScope
    private val client get() = model.feed.client
    private val mutableAnswers = MutableStateFlow<Map<String, AnswerState>>(emptyMap())
    private val imageLock = Mutex()
    private val settingLock = Mutex()
    private var settingSeq = 0L

    /** Interactions whose answer is on its way, or was too late; a card's buttons wait on it. */
    val answers: StateFlow<Map<String, AnswerState>> = mutableAnswers.asStateFlow()

    private val mutablePicked = MutableStateFlow<Picked?>(null)

    /** A model, level or mode the person picked, shown before the session reports it. */
    val picked: StateFlow<Picked?> = mutablePicked.asStateFlow()

    fun send(mode: PromptMode) = deliver(model.composer.take(mode))

    /** Sends a prompt, shown at once and dimmed until the agent shows it as its own; a steer or a queued one waits in the queue instead. */
    fun deliver(outgoing: Outgoing) {
        val id = outgoing.input.clientRequestId
        model.images.rememberOutgoing(id, outgoing.images)
        val localTargets = outgoing.images.map { ImageTarget.Local(it.id, name = null) }
        if (outgoing.input.mode == PromptMode.START) {
            model.feed.sent(PendingSend(id, outgoing.input.text, System.currentTimeMillis(), localTargets))
        }
        model.requestJump()
        scope.launch {
            val result = try {
                client.prompt(outgoing.input)
            } catch (error: ClientException) {
                model.feed.withdrawn(id)
                model.composer.restore(outgoing)
                events.emit(ChatEvent.Failed(error))
                return@launch
            }
            when (result) {
                is PromptResult.Accepted -> if (
                    result.v1.disposition == PromptDisposition.HANDLED ||
                    result.v1.disposition == PromptDisposition.QUEUED
                ) {
                    model.feed.withdrawn(id)
                }
                is PromptResult.Rejected -> {
                    model.feed.withdrawn(id)
                    model.composer.restore(outgoing)
                    refused(result.v1.rejection)
                }
            }
        }
    }

    fun stop() = act { client.abort() }

    fun answer(interactionId: String, reply: InteractionReply) {
        if (mutableAnswers.getAndUpdate { it + (interactionId to AnswerState.Sending) }[interactionId] == AnswerState.Sending) return
        scope.launch {
            val result = try {
                client.answer(InteractionAnswer(interactionId, reply))
            } catch (error: ClientException) {
                events.emit(ChatEvent.Failed(error))
                null
            }
            val stale = (result as? ActionResult.Rejected)?.v1?.rejection?.code == RejectionCode.STALE
            mutableAnswers.update { if (stale) it + (interactionId to AnswerState.Stale) else it - interactionId }
            when {
                stale -> events.emit(ChatEvent.AnsweredElsewhere)
                result is ActionResult.Rejected -> refused(result.v1.rejection)
            }
        }
    }

    fun cancelQueued(queueItemId: String) = act { client.cancelQueued(queueItemId) }

    fun stopTask(taskId: String) = act { client.stopTask(taskId) }

    /** The model, then the level when one is given: a level is checked against the model the session runs. */
    fun setModel(modelId: String, thinking: String?) = change(Picked(modelId = modelId, thinking = thinking)) {
        val set = client.setModel(modelId)
        if (set is ActionResult.Accepted && thinking != null) client.setThinking(thinking) else set
    }

    fun setThinking(thinking: String) = change(Picked(thinking = thinking)) { client.setThinking(thinking) }

    fun setMode(axis: String, value: String) = change(Picked(modes = mapOf(axis to value))) { client.setMode(axis, value) }

    fun compact() = act { client.compact() }

    fun rename(title: String) = act({ model.readSummary() }) { client.rename(title.trim()) }

    fun delete() = act({
        model.phone.sessionDeleted(model.sessionKey)
        events.emit(ChatEvent.Deleted)
    }) { client.delete() }

    fun fork() {
        scope.launch {
            when (val result = request { client.fork() }) {
                is NewSessionResult.Accepted -> events.emit(ChatEvent.OpenSession(result.v1.session))
                is NewSessionResult.Rejected -> refused(result.v1.rejection)
                null -> Unit
            }
        }
    }

    fun attachImage(uri: Uri) {
        scope.launch {
            imageLock.withLock {
                val budget = model.composer.imageBudget
                val image = if (budget > 0) images.read(uri, budget) else null
                if (image == null) events.emit(ChatEvent.ImageTooLarge) else model.composer.add(image)
            }
        }
    }

    /**
     * Shows [choice] at once and serializes setting requests so a thinking change after a model
     * switch always lands after the model switch. Earlier pending fields stay merged until the
     * latest change settles.
     */
    private fun change(choice: Picked, send: suspend () -> ActionResult) {
        val seq = ++settingSeq
        mutablePicked.update { it?.merge(choice) ?: choice }
        scope.launch {
            val result = settingLock.withLock { request(send) }
            when (result) {
                is ActionResult.Accepted -> delay(SETTLE_MS)
                is ActionResult.Rejected -> refused(result.v1.rejection)
                null -> Unit
            }
            if (settingSeq == seq) mutablePicked.value = null
        }
    }

    private fun act(onAccepted: suspend () -> Unit = {}, request: suspend () -> ActionResult) {
        scope.launch {
            when (val result = request(request)) {
                is ActionResult.Accepted -> onAccepted()
                is ActionResult.Rejected -> refused(result.v1.rejection)
                null -> Unit
            }
        }
    }

    /** A sign-in or terms refusal stays as a card in the Mac's own words, with their link; any other is said in passing. */
    private suspend fun refused(rejection: Rejection) {
        if (rejection.code == RejectionCode.AUTH && rejection.message.isNotEmpty()) model.showError(rejection.message)
        else events.emit(ChatEvent.Refused(rejection.code, rejection.message))
    }

    /** The answer, or `null` once the failure to get one is said. */
    private suspend fun <T> request(send: suspend () -> T): T? = try {
        send()
    } catch (error: ClientException) {
        events.emit(ChatEvent.Failed(error))
        null
    }

    private companion object {
        const val SETTLE_MS = 1_000L
    }
}
