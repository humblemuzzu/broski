package com.muzammil.broski.feature.inbox

import androidx.compose.foundation.background
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import com.muzammil.broski.design.SwipeAction
import com.muzammil.broski.design.SwipeActions
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.core.Agent
import com.muzammil.broski.core.MachineHealth
import com.muzammil.broski.core.MachineName
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.design.AgentMark
import com.muzammil.broski.design.BroskiTheme
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.label
import uniffi.broski_core.InboxRow
import uniffi.broski_core.InboxState

/**
 * One session, every one alike: the agent's mark, the title on one line, whether it is pinned or
 * muted, how long ago, and its state in a column of its own (a dot for needs you and done, the orb
 * while working), so the ages line up down the list. One that needs the person says what it asks on a
 * short second line; one whose Mac cannot be reached, or known only from the cached inbox, stays
 * listed, dimmed, with the machine's status there. A long press (a tap too while no chat opens) and
 * TalkBack offer Approve and Deny for a permission one tap answers, then the live terminal a Mac runs
 * it in, pin, read state and mute.
 */
@Composable
fun InboxRowItem(
    row: InboxRow,
    agent: Agent,
    health: MachineHealth?,
    showsMachine: Boolean,
    index: Int,
    count: Int,
    onOpen: (() -> Unit)?,
    busy: Boolean,
    pinned: Boolean,
    muted: Boolean,
    onAnswer: (Decision) -> Unit,
    onAction: (RowAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    val title = row.title ?: stringResource(R.string.inbox_untitled)
    val offline = row.cached || (health != null && !health.isOnline)
    val machine = MachineName.display(row.machineName)
    val look = RowLook(title, askLine(row, agent), health?.takeIf { offline }?.label(machine), machine.takeIf { showsMachine }, RowMarks(pinned, muted, row.liveTerminal != null))
    val decisions = row.quickDecisions
    val sessionActions = row.actions(pinned, muted)
    var menuOpen by remember { mutableStateOf(false) }
    val showMenu = { menuOpen = true }
    val open = onOpen ?: showMenu
    InboxCard(index, count, modifier) {
        SwipeActions(
            leading = leadingSwipes(sessionActions, onAction),
            trailing = trailingSwipes(decisions, busy, onAnswer),
        ) {
            InboxLine(
                look.line(row),
                onClick = open,
                onLongClick = showMenu,
                modifier = Modifier.background(Grouped.card).rowSemantics(rowDescription(row, look), accessibilityActions(decisions, sessionActions, onAnswer, onAction), offline, open),
            ) { AgentMark(agent, size = 22.dp) }
        }
        RowMenu(
            expanded = menuOpen,
            decisions = decisions,
            actions = sessionActions,
            busy = busy,
            onDismiss = { menuOpen = false },
            onAnswer = onAnswer,
            onAction = onAction,
        )
    }
}

/** A swipe right: Mark as Read or Unread, then Pin or Unpin, as iOS offers them. */
@Composable
private fun leadingSwipes(actions: List<RowAction>, onAction: (RowAction) -> Unit): List<SwipeAction> {
    val blue = if (MaterialTheme.colorScheme.surface.luminance() < 0.5f) Color(0xFF0A84FF) else Color(0xFF007AFF)
    val read = actions.firstOrNull { it == RowAction.MarkRead || it == RowAction.MarkUnread }
    val pin = actions.firstOrNull { it == RowAction.Pin || it == RowAction.Unpin }
    return listOfNotNull(
        read?.let { SwipeAction(stringResource(it.label), it.icon, blue) { onAction(it) } },
        pin?.let { SwipeAction(stringResource(it.label), it.icon, BroskiTheme.semantic.caution) { onAction(it) } },
    )
}

/** A swipe left: Approve and Deny, only for a permission one tap answers. */
@Composable
private fun trailingSwipes(decisions: List<Decision>, busy: Boolean, onAnswer: (Decision) -> Unit): List<SwipeAction> {
    val green = if (MaterialTheme.colorScheme.surface.luminance() < 0.5f) Color(0xFF30D158) else Color(0xFF34C759)
    return decisions.map { decision ->
        when (decision) {
            Decision.Approve -> SwipeAction(stringResource(decision.label), R.drawable.ic_check, green, !busy) { onAnswer(decision) }
            Decision.Deny -> SwipeAction(stringResource(decision.label), R.drawable.ic_close, MaterialTheme.colorScheme.error, !busy) { onAnswer(decision) }
        }
    }
}

/** What TalkBack reads: the state, then what it asks or its title, then where it runs and how its machine is. */
@Composable
private fun rowDescription(row: InboxRow, look: RowLook): String = stringResource(
    R.string.inbox_row_description,
    stringResource(row.state.label),
    look.ask ?: look.title,
    listOfNotNull(
        listOfNotNull(look.machine, row.folderName).joinToString(", ").ifEmpty { null },
        look.healthLabel,
        if (look.marks.terminal) stringResource(R.string.live_terminal_place) else null,
        if (look.marks.pinned) stringResource(R.string.inbox_pinned) else null,
        if (look.marks.muted) stringResource(R.string.inbox_muted) else null,
    ).joinToString(". "),
)

@Composable
private fun accessibilityActions(
    decisions: List<Decision>,
    sessionActions: List<RowAction>,
    onAnswer: (Decision) -> Unit,
    onAction: (RowAction) -> Unit,
): List<CustomAccessibilityAction> = decisions.map { decision ->
    CustomAccessibilityAction(stringResource(decision.label)) {
        onAnswer(decision)
        true
    }
} + sessionActions.map { action ->
    CustomAccessibilityAction(stringResource(action.label)) {
        onAction(action)
        true
    }
}

/** Dimmed while offline; one node for TalkBack that opens on a tap and offers every action. */
private fun Modifier.rowSemantics(description: String, actions: List<CustomAccessibilityAction>, offline: Boolean, open: () -> Unit) =
    alpha(if (offline) OFFLINE_ALPHA else 1f).clearAndSetSemantics {
        contentDescription = description
        customActions = actions
        onClick {
            open()
            true
        }
    }

/** "Claude Code wants to run npm test", or the agent's own words for any other ask; nothing without one. */
@Composable
private fun askLine(row: InboxRow, agent: Agent): String? = row.command
    ?.let { stringResource(R.string.inbox_wants_to_run, agent.name, it) }
    ?: row.ask

/** The words a row shows and the marks on its session. */
private class RowLook(
    val title: String,
    val ask: String?,
    val healthLabel: String?,
    /** The Mac's name, only while more than one is paired. */
    val machine: String?,
    val marks: RowMarks,
) {
    /** The second line: what the agent asks, else why its Mac cannot be reached. */
    @Composable
    fun line(row: InboxRow): InboxLineLook {
        val detail = when {
            row.state == InboxState.NEEDS_YOU && ask != null -> ask to BroskiTheme.semantic.needsYou
            healthLabel != null -> healthLabel to MaterialTheme.colorScheme.onSurfaceVariant
            else -> null
        }
        return InboxLineLook(title, detail, marks, row.updatedAt, row.state)
    }
}

val InboxState.label: Int
    get() = when (this) {
        InboxState.NEEDS_YOU -> R.string.inbox_section_needs_you
        InboxState.WORKING -> R.string.inbox_section_working
        InboxState.DONE -> R.string.inbox_section_done
        InboxState.IDLE -> R.string.inbox_section_idle
    }

val InboxGroup.label: Int
    get() = when (this) {
        InboxGroup.NEEDS_YOU -> R.string.inbox_section_needs_you
        InboxGroup.PINNED -> R.string.inbox_section_pinned
        InboxGroup.WORKING -> R.string.inbox_section_working
        InboxGroup.DONE -> R.string.inbox_section_done
        InboxGroup.IDLE -> R.string.inbox_section_idle
    }
