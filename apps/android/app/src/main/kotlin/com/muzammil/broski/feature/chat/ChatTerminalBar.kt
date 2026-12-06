package com.muzammil.broski.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.R
import com.muzammil.broski.app.MuxTerminalRoute
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.orb.OrbState
import com.muzammil.broski.feature.promptbar.PromptBar
import com.muzammil.broski.feature.promptbar.PromptFolder

/**
 * The composer of a conversation this phone may only watch while a Mac terminal runs it: Open Live
 * Terminal over a prompt bar whose message goes into that terminal while its agent is idle, and
 * otherwise opens the terminal with the message waiting in its prompt bar, kept here until sent.
 */
@Composable
fun LiveTerminalComposer(model: ChatViewModel, live: LiveTerminal, openTerminal: (MuxTerminalRoute) -> Unit) {
    val header by model.header.collectAsStateWithLifecycle()
    val machine = model.phone.machine(model.machineId)
    val cwd = live.cwd ?: header.cwd
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainer, modifier = Modifier.fillMaxWidth()) {
            Row(Modifier.padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Icon(painterResource(R.drawable.ic_terminal), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                Text(
                    stringResource(R.string.live_terminal_place),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f).padding(vertical = 12.dp),
                )
                TextButton(onClick = { openTerminal(live.route(model.machineId, header.cwd)) }) {
                    Text(stringResource(R.string.session_open_live_terminal))
                }
            }
        }
        PromptBar(
            id = "chat-terminal:${model.machineId}:${live.id}",
            state = model.composer,
            enabled = true,
            folder = if (machine != null && cwd != null) PromptFolder(machine, model.machineId, cwd) else null,
            onSend = model.terminal::send,
        )
    }
}

/** The conversation on its way from the bridge to a new terminal on [machineName]. */
@Composable
fun MovingToTerminalCard(machineName: String) {
    Surface(shape = MaterialTheme.shapes.large, color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
        Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Orb(OrbState.WORKING, size = 20.dp)
            Text(stringResource(R.string.chat_handoff_moving, machineName), style = MaterialTheme.typography.bodyMedium)
        }
    }
}
