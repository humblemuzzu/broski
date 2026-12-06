package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import java.util.Collections
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.selects.select
import uniffi.broski_core.MuxUpload
import uniffi.broski_core.MuxUploadProgress
import uniffi.broski_core.NoHandle
import uniffi.broski_mux_proto.MuxUploaded

/**
 * A terminal transport a test scripts: the events it plays, what the Mac answers a prompt, a claim, an
 * upload (refused at once, or landing once [uploadGate] completes, when there is one) and a pasteboard
 * write, and everything the screen sent it.
 */
internal class ScriptedTransport(
    override val sharesSize: Boolean,
    private val outcome: SendOutcome = SendOutcome.Sent,
    private val claimFailure: WorkspaceFailure? = null,
    override val givesSizeBack: Boolean = true,
    private val uploaded: Answer<MuxUploaded> = Answer.Done(MuxUploaded("/tmp/landed.txt", pasted = false)),
    private val uploadGate: CompletableDeferred<Unit>? = null,
    private val copyFailure: WorkspaceFailure? = null,
) : TerminalTransport {
    val events = Channel<TerminalEvent>(Channel.UNLIMITED)
    val typed: MutableList<ByteArray> = Collections.synchronizedList(mutableListOf())
    val answers: MutableList<ByteArray> = Collections.synchronizedList(mutableListOf())
    val resizes: MutableList<TerminalSize> = Collections.synchronizedList(mutableListOf())
    val claims: MutableList<Boolean> = Collections.synchronizedList(mutableListOf())
    val focuses: MutableList<Boolean> = Collections.synchronizedList(mutableListOf())
    val uploads: MutableList<Pair<String, Int>> = Collections.synchronizedList(mutableListOf())
    val begun: MutableList<ScriptedUpload> = Collections.synchronizedList(mutableListOf())
    val copies: MutableList<String> = Collections.synchronizedList(mutableListOf())

    override val facts = MutableStateFlow(TerminalFacts(upload = true, clipboard = true))

    override suspend fun run() = Unit

    override suspend fun next(): TerminalEvent? = events.receiveCatching().getOrNull()

    override suspend fun type(bytes: ByteArray): SendRefusal? {
        typed += bytes
        return null
    }

    override suspend fun answer(bytes: ByteArray) {
        answers += bytes
    }

    override suspend fun resize(size: TerminalSize) {
        resizes += size
    }

    override fun focus(focused: Boolean) {
        focuses += focused
    }

    override suspend fun claim(take: Boolean): WorkspaceFailure? {
        claims += take
        return claimFailure
    }

    override suspend fun send(text: String) = outcome

    override suspend fun interrupt() = false

    override fun upload(name: String, bytes: ByteArray): Answer<MuxUpload> {
        uploads += name to bytes.size
        return when (uploaded) {
            is Answer.Done -> Answer.Done(ScriptedUpload(bytes.size.toULong(), uploaded.value, uploadGate).also { begun += it })
            is Answer.Failed -> uploaded
        }
    }

    override suspend fun copyToMac(text: String): WorkspaceFailure? {
        copies += text
        return copyFailure
    }

    override fun close() = events.cancel()
}

/** An upload that has sent half its bytes (rounded down) and lands with [landed] once [gate] opens, unless cancelled first. */
internal class ScriptedUpload(private val size: ULong, private val landed: MuxUploaded, private val gate: CompletableDeferred<Unit>?) : MuxUpload(NoHandle) {
    private val cancels = CompletableDeferred<Unit>()
    private val progress = Channel<MuxUploadProgress>(Channel.UNLIMITED).apply { trySend(MuxUploadProgress(size / 2u, size)) }

    val cancelled: Boolean get() = cancels.isCompleted

    override fun cancel() {
        cancels.complete(Unit)
    }

    override suspend fun nextProgress(): MuxUploadProgress? = progress.receiveCatching().getOrNull()

    override suspend fun finish(): MuxUploaded? {
        val lands = gate == null || select {
            gate.onAwait { true }
            cancels.onAwait { false }
        }
        if (lands) progress.trySend(MuxUploadProgress(size, size))
        progress.close()
        return landed.takeIf { lands }
    }
}
