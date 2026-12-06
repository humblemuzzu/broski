package com.muzammil.broski.feature.workspace.terminal

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.design.BroskiMotion
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.orb.OrbState
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.chat.composer.AttachButton
import com.muzammil.broski.feature.chat.composer.AttachChoice
import com.muzammil.broski.feature.chat.composer.ComposerState
import com.muzammil.broski.feature.chat.composer.rememberCamera
import com.muzammil.broski.feature.workspace.sentence
import java.io.ByteArrayOutputStream
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * `+` in the terminal's prompt bar: what goes from the phone to the Mac. Where the Mac takes files, a
 * photo or video from the system picker, a photo from the camera app or any file from the documents
 * picker, each sent into the terminal ([onPicked] `null` while one is on its way); where it takes text
 * for its pasteboard, the phone's clipboard. None needs a permission.
 */
@Composable
fun SendToMacMenu(onPicked: ((Uri) -> Unit)?, onSendClipboard: (() -> Unit)?) {
    val picked by rememberUpdatedState(onPicked)
    val media = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri -> uri?.let { picked?.invoke(it) } }
    val camera = rememberCamera { uri -> picked?.invoke(uri) }
    val document = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> uri?.let { picked?.invoke(it) } }
    val files = if (onPicked == null) {
        emptyList()
    } else {
        listOf(
            AttachChoice(R.string.composer_attach_photos, R.drawable.ic_photo_library) {
                media.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
            },
            AttachChoice(R.string.composer_attach_camera, R.drawable.ic_photo_camera, camera),
            AttachChoice(R.string.terminal_upload_file, R.drawable.ic_description) { document.launch(arrayOf("*/*")) },
        )
    }
    val choices = files + listOfNotNull(onSendClipboard?.let { AttachChoice(R.string.terminal_send_to_mac, R.drawable.ic_laptop_mac, it) })
    AttachButton(choices, stringResource(R.string.terminal_send_to_mac_menu), enabled = choices.isNotEmpty())
}

/** The file on its way into the terminal, how much of it went, and Cancel; "Cancelled" a moment once cancelled. */
@Composable
fun UploadBar(uploading: Uploading?, onCancel: () -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = uploading != null,
        enter = fadeIn(BroskiMotion.spring()) + scaleIn(BroskiMotion.spring(), initialScale = 0.96f),
        exit = fadeOut(BroskiMotion.spring()) + scaleOut(BroskiMotion.spring(), targetScale = 0.96f),
        modifier = modifier,
    ) {
        val shown = uploading ?: return@AnimatedVisibility
        val name = shown.name
        Surface(shape = MaterialTheme.shapes.extraLarge, tonalElevation = 6.dp, shadowElevation = 6.dp) {
            Column(Modifier.width(IntrinsicSize.Max).padding(start = 16.dp, end = 8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (!shown.cancelled) Orb(OrbState.WORKING, size = 18.dp)
                    Text(
                        when {
                            shown.cancelled -> stringResource(R.string.terminal_upload_cancelled)
                            name == null -> stringResource(R.string.terminal_upload_reading)
                            else -> stringResource(R.string.terminal_upload_sending, name)
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 1,
                        overflow = TextOverflow.MiddleEllipsis,
                        modifier = Modifier.widthIn(max = 220.dp).padding(vertical = if (shown.cancelled) 14.dp else 0.dp),
                    )
                    if (!shown.cancelled) TextButton(onClick = onCancel) { Text(stringResource(R.string.action_cancel)) }
                }
                shown.sent?.takeUnless { shown.cancelled }?.let { sent ->
                    val progress by animateFloatAsState(sent, BroskiMotion.spring(), label = "upload progress")
                    LinearProgressIndicator(
                        progress = { progress },
                        modifier = Modifier.fillMaxWidth().padding(end = 8.dp, bottom = 12.dp),
                        drawStopIndicator = {},
                    )
                }
            }
        }
    }
}

/** What crosses to and from the Mac, floating over the terminal's top: a program's copy on offer, a file on its way. */
@Composable
fun Exchanges(exchange: TerminalExchange, clipboard: TerminalClipboard) {
    val offer by exchange.offer.collectAsStateWithLifecycle()
    val uploading by exchange.uploading.collectAsStateWithLifecycle()
    CopiedOffer(visible = offer != null, onCopy = clipboard.takeMacCopy, onDismiss = exchange::dismissOffer)
    UploadBar(uploading, onCancel = exchange::cancelUpload)
}

/** The prompt bar's `+` for what the Mac takes from the phone (files into the terminal, text for its pasteboard); none when it takes neither. */
@Composable
fun sendToMac(terminal: TerminalViewModel, facts: TerminalFacts, clipboard: TerminalClipboard): (@Composable () -> Unit)? {
    val exchange = terminal.exchange ?: return null
    if (!facts.upload && !facts.clipboard) return null
    val resolver = LocalContext.current.contentResolver
    val uploading by exchange.uploading.collectAsStateWithLifecycle()
    val pick: ((Uri) -> Unit)? = if (facts.upload && uploading == null) ({ uri -> exchange.upload(UriSource(resolver, uri)) }) else null
    val sendClipboard = clipboard.sendToMac.takeIf { facts.clipboard }
    return { SendToMacMenu(pick, sendClipboard) }
}

/** Each upload's end: a landed file's path into the prompt bar as one word, anything else said in the snackbar. */
@Composable
fun UploadEnds(exchange: TerminalExchange, prompt: ComposerState, snackbar: SnackbarHostState) {
    val resources = LocalResources.current
    val haptics = LocalHapticFeedback.current
    LaunchedEffect(exchange) {
        exchange.uploadEnds.collect { end ->
            haptics.perform(if (end is UploadEnd.Landed || end is UploadEnd.Typed) Haptic.Success else Haptic.Failure)
            val words = when (end) {
                is UploadEnd.Landed -> {
                    prompt.input.setTextAndPlaceCursorAtEnd(withWord(prompt.input.text.toString(), end.word))
                    null
                }
                is UploadEnd.Typed -> resources.getString(R.string.terminal_upload_typed, end.name)
                is UploadEnd.TooLarge -> resources.getString(R.string.terminal_upload_too_large, end.name)
                UploadEnd.Unreadable -> resources.getString(R.string.terminal_upload_unreadable)
                is UploadEnd.Refused -> resources.getString(R.string.terminal_upload_refused, end.name, end.failure.sentence(resources))
            }
            words?.let { snackbar.showSnackbar(it) }
        }
    }
}

/** A picked photo, video or document, read through the app's content resolver. */
class UriSource(private val resolver: ContentResolver, private val uri: Uri) : UploadSource {
    override suspend fun read(limit: Int): PickedFile = withContext(Dispatchers.IO) {
        val name = displayName() ?: uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: UNNAMED
        val input = resolver.openInputStream(uri) ?: throw IOException("nothing to read at $uri")
        input.use { stream ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(BUFFER_BYTES)
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                out.write(buffer, 0, read)
                if (out.size() > limit) return@withContext PickedFile(name, null)
            }
            PickedFile(name, out.toByteArray())
        }
    }

    private fun displayName(): String? = try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0)?.takeIf { it.isNotBlank() } else null
        }
    } catch (_: SecurityException) {
        null
    }

    private companion object {
        const val BUFFER_BYTES = 64 * 1024

        /** The Mac keeps a file's name to a safe last component; one the phone cannot name still needs one. */
        const val UNNAMED = "file"
    }
}
