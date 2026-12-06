package com.muzammil.broski.feature.terminals

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.core.terminalAgent
import com.muzammil.broski.design.AgentMark
import com.muzammil.broski.design.BroskiTheme
import com.muzammil.broski.design.Dot
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.SwipeAction
import com.muzammil.broski.design.SwipeActions
import com.muzammil.broski.design.mono
import com.muzammil.broski.design.orb.OrbState
import com.muzammil.broski.design.perform
import com.muzammil.broski.design.shortAge
import com.muzammil.broski.feature.workspace.lastComponent
import uniffi.broski_mux_proto.MuxStatusState
import uniffi.broski_mux_proto.MuxTerminal

/**
 * One terminal, in the inbox's row anatomy: the agent's mark (a terminal's when no agent runs in
 * it), its title on one line, what its agent says or where it runs under it, how long since its agent
 * last reported, and its state in a column of its own; the last lines of its screen under that, when
 * its app can read them. A swipe or a long press closes it.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun TerminalRowItem(
    terminal: MuxTerminal,
    preview: String?,
    index: Int,
    count: Int,
    onOpen: () -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var menuOpen by remember { mutableStateOf(false) }
    val haptics = LocalHapticFeedback.current
    val closeLabel = stringResource(R.string.terminal_close)
    val description = rowDescription(terminal)
    Box(
        modifier
            .fillMaxWidth()
            .padding(horizontal = Grouped.margin)
            .clip(Grouped.shape(index, count))
            .background(Grouped.card),
    ) {
        SwipeActions(
            leading = emptyList(),
            trailing = listOf(SwipeAction(closeLabel, R.drawable.ic_close, MaterialTheme.colorScheme.error, onClick = onClose)),
        ) {
            RowBody(
                terminal,
                preview,
                Modifier
                    .background(Grouped.card)
                    .combinedClickable(
                        onClick = onOpen,
                        onLongClick = {
                            haptics.perform(Haptic.Expand)
                            menuOpen = true
                        },
                    )
                    .clearAndSetSemantics {
                        contentDescription = description
                        customActions = listOf(CustomAccessibilityAction(closeLabel) { onClose(); true })
                        onClick { onOpen(); true }
                    },
            )
        }
        if (index > 0) {
            HorizontalDivider(Modifier.align(Alignment.TopStart).padding(start = SEPARATOR_INSET), thickness = 0.5.dp, color = MaterialTheme.colorScheme.outlineVariant)
        }
        DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
            DropdownMenuItem(
                text = { Text(closeLabel, color = MaterialTheme.colorScheme.error) },
                leadingIcon = { Icon(painterResource(R.drawable.ic_close), contentDescription = null, tint = MaterialTheme.colorScheme.error) },
                onClick = {
                    menuOpen = false
                    onClose()
                },
            )
        }
    }
}

/** Where the hairline between rows starts: under the title, past the mark. */
private val SEPARATOR_INSET = 16.dp + 22.dp + 12.dp

@Composable
private fun RowBody(terminal: MuxTerminal, preview: String?, modifier: Modifier) {
    Column(modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 11.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            TerminalMark(terminal)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(terminal.title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
                detailLine(terminal)?.let { line ->
                    Text(line, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp, lineHeight = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            terminal.status?.let { status ->
                Text(
                    shortAge(status.atMs.toLong()),
                    style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Box(Modifier.width(18.dp), contentAlignment = Alignment.Center) { StatusMark(terminal.status?.state) }
        }
        preview?.lastLines()?.let { lines ->
            Text(
                lines,
                style = MaterialTheme.typography.bodySmall.mono(),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = PREVIEW_LINES,
                softWrap = false,
                overflow = TextOverflow.Clip,
                modifier = Modifier.padding(start = 22.dp + 12.dp),
            )
        }
    }
}

/** What the terminal's agent says it is doing, else the folder it runs in, by its name as the inbox names it. */
private fun detailLine(terminal: MuxTerminal): String? =
    terminal.status?.msg?.takeIf { it.isNotBlank() } ?: terminal.cwd?.let(::lastComponent)

private fun String.lastLines(): String? = lines().filter { it.isNotBlank() }.takeLast(PREVIEW_LINES).joinToString("\n").ifEmpty { null }

private const val PREVIEW_LINES = 3

@Composable
private fun TerminalMark(terminal: MuxTerminal) {
    val agent = terminalAgent(terminal)
    if (agent != null) {
        AgentMark(agent, size = 22.dp)
    } else {
        Icon(painterResource(R.drawable.ic_terminal), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
    }
}

@Composable
private fun StatusMark(state: MuxStatusState?) {
    when (state) {
        MuxStatusState.BLOCKED -> Dot(BroskiTheme.semantic.needsYou)
        MuxStatusState.WORKING -> Orb(OrbState.WORKING, size = 18.dp)
        MuxStatusState.DONE -> Dot(BroskiTheme.semantic.done)
        MuxStatusState.ERROR -> Dot(MaterialTheme.colorScheme.error)
        MuxStatusState.IDLE, null -> Unit
    }
}

/** What TalkBack reads: the agent's state, the title, then what it says or where it runs. */
@Composable
private fun rowDescription(terminal: MuxTerminal): String {
    val state = terminal.status?.state?.let { stringResource(it.label) }
    return listOfNotNull(state, terminal.title, detailLine(terminal)).joinToString(". ")
}

private val MuxStatusState.label: Int
    get() = when (this) {
        MuxStatusState.IDLE -> R.string.terminals_status_idle
        MuxStatusState.WORKING -> R.string.terminals_status_working
        MuxStatusState.BLOCKED -> R.string.terminals_status_blocked
        MuxStatusState.DONE -> R.string.terminals_status_done
        MuxStatusState.ERROR -> R.string.terminals_status_error
    }
