package com.muzammil.broski.feature.workspace.terminal

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.app.WaitingMessage
import com.muzammil.broski.design.BroskiMotion
import com.muzammil.broski.design.mono
import com.muzammil.broski.feature.workspace.WorkspaceType
import com.muzammil.broski.feature.workspace.sentence

@Composable
fun CloseTerminalDialog(onClose: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.terminal_close_title)) },
        text = { Text(stringResource(R.string.terminal_close_body)) },
        confirmButton = {
            TextButton(onClick = onClose, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                Text(stringResource(R.string.terminal_close))
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

/** A paste with a line break runs each line as it lands; the person sees exactly what would run first. */
@Composable
fun UnsafePasteDialog(text: String, onPaste: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.terminal_unsafe_paste_title)) },
        text = {
            Text(
                text,
                style = MaterialTheme.typography.bodySmall.mono(),
                modifier = Modifier.heightIn(max = 240.dp).verticalScroll(rememberScrollState()),
            )
        },
        confirmButton = { TextButton(onClick = onPaste) { Text(stringResource(R.string.terminal_paste)) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) } },
    )
}

/** Copy or let go of what was selected, floating over the top of the terminal. */
@Composable
fun SelectionBar(visible: Boolean, onCopy: () -> Unit, onCancel: () -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn(BroskiMotion.spring()) + scaleIn(BroskiMotion.spring()),
        exit = fadeOut(BroskiMotion.spring()) + scaleOut(BroskiMotion.spring()),
        modifier = modifier,
    ) {
        Surface(shape = MaterialTheme.shapes.extraLarge, tonalElevation = 6.dp, shadowElevation = 6.dp) {
            Row(Modifier.padding(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = onCopy) { Text(stringResource(R.string.terminal_copy)) }
                TextButton(onClick = onCancel) { Text(stringResource(R.string.action_cancel)) }
            }
        }
    }
}

/** What a program copied on the Mac, offered quietly: only Copy Here puts it on the phone's clipboard. */
@Composable
fun CopiedOffer(visible: Boolean, onCopy: () -> Unit, onDismiss: () -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn(BroskiMotion.spring()) + scaleIn(BroskiMotion.spring(), initialScale = 0.96f),
        exit = fadeOut(BroskiMotion.spring()) + scaleOut(BroskiMotion.spring(), targetScale = 0.96f),
        modifier = modifier,
    ) {
        Surface(shape = MaterialTheme.shapes.extraLarge, tonalElevation = 6.dp, shadowElevation = 6.dp) {
            Row(Modifier.padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.terminal_copied_on_mac), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                TextButton(onClick = onCopy) { Text(stringResource(R.string.terminal_copy_here)) }
                IconButton(onClick = onDismiss) {
                    Icon(painterResource(R.drawable.ic_close), contentDescription = stringResource(R.string.terminal_copied_dismiss), modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

@Composable
fun JumpToBottom(onClick: () -> Unit, modifier: Modifier = Modifier) {
    SmallFloatingActionButton(onClick = onClick, modifier = modifier) {
        Icon(painterResource(R.drawable.ic_keyboard_arrow_down), contentDescription = stringResource(R.string.terminal_jump_to_bottom))
    }
}

/** What the terminal is doing, or how it ended, as a plain centred line under the bar. */
@Composable
fun TerminalNote(state: TerminalState, modifier: Modifier = Modifier) {
    when (state) {
        TerminalState.Opening -> NoteLine(R.drawable.ic_schedule, stringResource(R.string.terminal_opening), modifier)
        is TerminalState.Exited -> NoteLine(R.drawable.ic_stop, terminalEndText(state), modifier)
        TerminalState.Closed -> NoteLine(R.drawable.ic_stop, stringResource(R.string.terminal_closed), modifier)
        TerminalState.Reconnecting -> NoteLine(R.drawable.ic_sync, stringResource(R.string.terminal_reconnecting), modifier)
        TerminalState.ProviderGone -> NoteLine(R.drawable.ic_warning, stringResource(R.string.terminal_provider_gone), modifier)
        TerminalState.Unsupported -> NoteLine(R.drawable.ic_warning, stringResource(R.string.terminal_unsupported), modifier)
        is TerminalState.Failed -> NoteLine(R.drawable.ic_warning, state.message ?: stringResource(R.string.workspace_failure_closed), modifier)
        TerminalState.Live -> Unit
    }
}

/** Why the Mac did not take the last prompt (the prompt bar still holds it), keystroke or claim of the size. */
@Composable
fun RefusalNote(refusal: SendRefusal?, modifier: Modifier = Modifier) {
    val text = when (refusal) {
        null -> return
        SendRefusal.HumanTyping -> stringResource(R.string.terminal_refused_typing)
        SendRefusal.AgentBusy -> stringResource(R.string.terminal_refused_busy)
        SendRefusal.AgentBlocked -> stringResource(R.string.terminal_refused_blocked)
        SendRefusal.Reconnecting -> stringResource(R.string.terminal_refused_reconnecting)
        is SendRefusal.Failed -> refusal.failure.sentence()
    }
    NoteLine(R.drawable.ic_info, text, modifier)
}

/** Why a chat's message waits in the prompt bar rather than in the terminal, until it is sent from here. */
@Composable
fun WaitingNote(why: WaitingMessage.Why, modifier: Modifier = Modifier) {
    val text = stringResource(
        when (why) {
            WaitingMessage.Why.AgentBusy -> R.string.terminal_waiting_busy
            WaitingMessage.Why.AgentAsking -> R.string.terminal_waiting_asking
            WaitingMessage.Why.SomeoneTyping -> R.string.terminal_waiting_typing
            WaitingMessage.Why.NoIdleCheck -> R.string.terminal_waiting_no_idle_check
        },
    )
    NoteLine(R.drawable.ic_info, text, modifier)
}

@Composable
private fun NoteLine(@DrawableRes icon: Int, text: String, modifier: Modifier) {
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(painterResource(icon), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(16.dp))
        Text(text, style = WorkspaceType.footnoteMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/** "Exited with code 1", "Ended by SIGTERM": how a terminal's program ended. */
@Composable
fun terminalEndText(state: TerminalState.Exited): String = when {
    state.signal != null -> stringResource(R.string.terminal_exited_signal, state.signal)
    state.signalNumber != null -> stringResource(R.string.terminal_exited_signal_number, state.signalNumber)
    state.exitCode != null && state.exitCode != 0L -> stringResource(R.string.terminal_exited_code, state.exitCode)
    else -> stringResource(R.string.terminal_exited)
}
