package com.muzammil.broski.feature.terminals

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.core.MachineName
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.design.EmptyState
import com.muzammil.broski.design.GlassCircleButton
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.GroupedRow
import com.muzammil.broski.design.LoadingOrb
import com.muzammil.broski.design.PrimaryButton
import com.muzammil.broski.design.label

/** A Mac's name over its terminals, while more than one is paired. */
@Composable
fun MacHeader(name: String) {
    Text(
        name,
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.padding(start = Grouped.margin + 16.dp, end = Grouped.margin + 16.dp, top = 20.dp).semantics { heading() },
    )
}

/** The space and tab, or session and window, the card's terminals are in. */
@Composable
fun GroupLabel(label: String, modifier: Modifier = Modifier) {
    Text(
        label,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        fontSize = 13.sp,
        lineHeight = 17.sp,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier.padding(start = Grouped.margin + 16.dp, end = Grouped.margin + 16.dp, bottom = 6.dp),
    )
}

/** A Mac whose Broski predates its terminals over the link, among others that serve them. */
@Composable
fun UpdateRow(name: String) {
    GroupedRow(
        index = 0,
        count = 1,
        onClick = null,
        modifier = Modifier.padding(top = 8.dp),
        leading = { Icon(painterResource(R.drawable.ic_info), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        supporting = { Text(stringResource(R.string.terminals_update_body)) },
    ) {
        Text(stringResource(R.string.terminals_update_title, name))
    }
}

/** New Terminal: at once where one app can open it, else a menu of the apps (and Macs) that can. */
@Composable
fun NewTerminalMenu(choices: List<NewTerminalChoice>, onCreate: (NewTerminalChoice) -> Unit, anchor: @Composable (open: () -> Unit) -> Unit) {
    if (choices.isEmpty()) return
    var open by remember { mutableStateOf(false) }
    val namesMacs = choices.map { it.machineId }.distinct().size > 1
    Box {
        anchor { if (choices.size == 1) onCreate(choices.single()) else open = true }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            choices.forEach { choice ->
                DropdownMenuItem(
                    text = {
                        Text(if (namesMacs) stringResource(R.string.terminals_new_in_on, choice.provider.label, choice.machineName) else choice.provider.label)
                    },
                    leadingIcon = { Icon(painterResource(R.drawable.ic_terminal), contentDescription = null) },
                    onClick = {
                        open = false
                        onCreate(choice)
                    },
                )
            }
        }
    }
}

@Composable
fun NewTerminalButton(choices: List<NewTerminalChoice>, onCreate: (NewTerminalChoice) -> Unit) {
    NewTerminalMenu(choices, onCreate) { open -> GlassCircleButton(R.drawable.ic_add, stringResource(R.string.terminals_new), open) }
}

/** What fills the tab when it lists nothing: the Macs on their way, out of reach, too old, or no terminal open. */
@Composable
fun TerminalsEmptyState(state: TerminalsUiState, onCreate: (NewTerminalChoice) -> Unit, modifier: Modifier = Modifier) {
    if (state.loading) {
        LoadingOrb(modifier, size = 64.dp, label = stringResource(R.string.terminals_loading))
        return
    }
    if (!state.empty) return
    val online = state.macs.filter { it.machine.health.isOnline }
    val away = state.macs.firstOrNull()
    when {
        away != null && online.isEmpty() -> EmptyState(
            title = away.machine.health.label(MachineName.display(away.machine.name)),
            body = stringResource(R.string.terminals_back_soon, away.machine.name),
            modifier = modifier,
        )
        online.isNotEmpty() && online.all { it.needsUpdate } -> EmptyState(
            title = stringResource(R.string.terminals_update_title, online.first().machine.name),
            body = stringResource(R.string.terminals_update_body),
            modifier = modifier,
        )
        else -> EmptyState(
            title = stringResource(R.string.terminals_empty_title),
            body = stringResource(R.string.terminals_empty_body),
            modifier = modifier,
            action = {
                NewTerminalMenu(state.choices, onCreate) { open ->
                    PrimaryButton(stringResource(R.string.terminals_new), open, icon = R.drawable.ic_add)
                }
            },
        )
    }
}
