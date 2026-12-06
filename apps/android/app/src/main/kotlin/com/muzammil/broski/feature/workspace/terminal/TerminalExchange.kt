package com.muzammil.broski.feature.workspace.terminal

import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.WorkspaceFailure
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import uniffi.broski_core.muxQuotedPath

/** A file the person picked: its name, and its bytes unless it is larger than the Mac takes. */
class PickedFile(val name: String, val bytes: ByteArray?)

/** Where a picked file is read from once its upload starts; an unreadable one throws [IOException]. */
fun interface UploadSource {
    suspend fun read(limit: Int): PickedFile
}

/** A file on its way into the terminal; [name] is `null` while it is still being read on the phone. */
data class Uploading(val name: String?)

/** How an upload ended. */
sealed interface UploadEnd {
    /** The file is on the Mac; [word] is its path as one shell word, for the prompt bar. */
    data class Landed(val name: String, val word: String) : UploadEnd

    /** The terminal's app typed the file's path itself. */
    data class Typed(val name: String) : UploadEnd

    data class TooLarge(val name: String) : UploadEnd

    data object Unreadable : UploadEnd

    data class Refused(val name: String, val failure: WorkspaceFailure) : UploadEnd
}

/** What became of text the person sent to the Mac's pasteboard. */
sealed interface MacCopy {
    data object Sent : MacCopy

    data object Empty : MacCopy

    data object TooLong : MacCopy

    data class Failed(val failure: WorkspaceFailure) : MacCopy
}

/**
 * What crosses between the phone and the Mac beside typing: files into the terminal, one at a time and
 * given up when the person cancels; what a program copied on the Mac, offered until the person copies
 * it here or lets it go; and text the person sends to the Mac's pasteboard. Nothing reaches either
 * clipboard without the person's tap.
 */
class TerminalExchange(private val transport: TerminalTransport, private val scope: CoroutineScope) {
    private val mutableUploading = MutableStateFlow<Uploading?>(null)
    private val ends = Channel<UploadEnd>(Channel.BUFFERED)
    private val mutableOffer = MutableStateFlow<String?>(null)
    private var job: Job? = null

    val uploading: StateFlow<Uploading?> = mutableUploading.asStateFlow()

    /** Each upload's end, once. */
    val uploadEnds: Flow<UploadEnd> = ends.receiveAsFlow()

    /** The newest copy a program made on the Mac that the person has neither taken nor let go. */
    val offer: StateFlow<String?> = mutableOffer.asStateFlow()

    /** Starts sending [source]'s file, unless one is still on its way. */
    fun upload(source: UploadSource) {
        if (job?.isActive == true) return
        mutableUploading.value = Uploading(null)
        job = scope.launch {
            try {
                ends.send(send(source))
            } finally {
                mutableUploading.value = null
            }
        }
    }

    /** Gives up the file on its way; the Mac keeps nothing of it. */
    fun cancelUpload() {
        job?.cancel()
    }

    fun copied(text: String) {
        mutableOffer.value = text
    }

    fun dismissOffer() {
        mutableOffer.value = null
    }

    /** The offered copy, for the phone's clipboard; the offer goes with it. */
    fun takeOffer(): String? = mutableOffer.getAndUpdate { null }

    suspend fun copyToMac(text: String): MacCopy = when {
        text.isEmpty() -> MacCopy.Empty
        text.encodeToByteArray().size > MAX_COPY_BYTES -> MacCopy.TooLong
        else -> transport.copyToMac(text)?.let(MacCopy::Failed) ?: MacCopy.Sent
    }

    private suspend fun send(source: UploadSource): UploadEnd {
        val file = try {
            source.read(MAX_UPLOAD_BYTES)
        } catch (_: IOException) {
            return UploadEnd.Unreadable
        }
        val bytes = file.bytes ?: return UploadEnd.TooLarge(file.name)
        mutableUploading.value = Uploading(file.name)
        return when (val sent = transport.upload(file.name, bytes)) {
            is Answer.Done -> if (sent.value.pasted) UploadEnd.Typed(file.name) else UploadEnd.Landed(file.name, muxQuotedPath(sent.value.path))
            is Answer.Failed -> UploadEnd.Refused(file.name, sent.failure)
        }
    }

    companion object {
        /** The most the Mac takes in one upload (`mux.upload_begin`'s 25 MiB). */
        const val MAX_UPLOAD_BYTES = 25 * 1024 * 1024

        /** The most its pasteboard takes from the phone (`mux.clipboard_set`'s 32 KiB). */
        const val MAX_COPY_BYTES = 32 * 1024
    }
}

/** [draft] with [word] as a word of its own after it, and a space to type on from. */
fun withWord(draft: String, word: String): String {
    val gap = if (draft.isEmpty() || draft.last().isWhitespace()) "" else " "
    return "$draft$gap$word "
}
