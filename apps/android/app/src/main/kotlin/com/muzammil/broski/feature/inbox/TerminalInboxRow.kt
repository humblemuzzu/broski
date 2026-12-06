package com.muzammil.broski.feature.inbox

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.core.MachineHealth
import com.muzammil.broski.core.MachineName
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.core.terminalAgent
import com.muzammil.broski.design.AgentMark
import com.muzammil.broski.design.BroskiTheme
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.label
import uniffi.broski_core.InboxState
import uniffi.broski_core.TerminalRow
import uniffi.broski_mux_proto.MuxStatusState

/**
 * A terminal on a Mac whose agent reports its status and runs no conversation Broski knows, in a
 * session row's anatomy: the agent's mark beside the terminal mark (a terminal glyph alone for an
 * agent with no name), the terminal's title, what the agent says while it needs the person, the age
 * of the agent's report and its state. A tap opens the terminal; it has nothing to pin, mute or mark.
 */
@Composable
fun TerminalInboxRow(
    row: TerminalRow,
    health: MachineHealth?,
    showsMachine: Boolean,
    index: Int,
    count: Int,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val offline = health != null && !health.isOnline
    val machine = MachineName.display(row.machineName)
    val healthLabel = health?.takeIf { offline }?.label(machine)
    val ask = row.status.msg?.takeIf { row.state == InboxState.NEEDS_YOU && it.isNotBlank() }
    val detail = when {
        ask != null -> ask to BroskiTheme.semantic.needsYou
        healthLabel != null -> healthLabel to MaterialTheme.colorScheme.onSurfaceVariant
        else -> null
    }
    val agent = terminalAgent(row)
    val look = InboxLineLook(row.title, detail, RowMarks(terminal = agent != null), row.at, row.state, failed = row.status.state == MuxStatusState.ERROR)
    val description = stringResource(
        R.string.inbox_row_description,
        stringResource(row.state.label),
        ask ?: row.title,
        listOfNotNull(stringResource(R.string.live_terminal_place), machine.takeIf { showsMachine }, healthLabel).joinToString(". "),
    )
    InboxCard(index, count, modifier) {
        InboxLine(
            look,
            onClick = onOpen,
            onLongClick = null,
            modifier = Modifier
                .background(Grouped.card)
                .alpha(if (offline) OFFLINE_ALPHA else 1f)
                .clearAndSetSemantics {
                    contentDescription = description
                    onClick {
                        onOpen()
                        true
                    }
                },
        ) {
            if (agent != null) {
                AgentMark(agent, size = 22.dp)
            } else {
                Icon(painterResource(R.drawable.ic_terminal), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(22.dp))
            }
        }
    }
}
