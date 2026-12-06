package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.R
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.workspace.PathTopBar
import com.muzammil.broski.feature.workspace.lastComponent

/**
 * The terminal's name (the program's own title, else its folder's) and, for one another screen may
 * size, a quiet line saying who sizes it, with the one action that changes it: fit it to this phone,
 * or give the size back to the Mac where the terminal's provider can. Reader opens the conversation
 * the terminal's program runs, while it runs one Broski knows.
 */
@Composable
fun TerminalTopBar(terminal: TerminalViewModel, cwd: String?, live: Boolean, onBack: () -> Unit, onReader: (() -> Unit)?) {
    val title by terminal.title.collectAsStateWithLifecycle()
    val sizing by terminal.sizing.collectAsStateWithLifecycle()
    val shared = terminal.sharesSize && live
    val name = title?.takeIf { it.isNotBlank() } ?: cwd?.let(::lastComponent) ?: stringResource(R.string.terminal_title)
    val line = when (val size = sizing) {
        is Sizing.Watching -> stringResource(R.string.terminal_sized_by_mac, size.cols, size.rows)
        Sizing.Phone -> stringResource(R.string.terminal_sized_by_phone)
    }
    PathTopBar(name, if (shared) line else cwd, onBack, containerColor = Color.Transparent, mono = !shared) {
        onReader?.let { ReaderAction(it) }
        if (shared && (sizing is Sizing.Watching || terminal.givesSizeBack)) SizeAction(sizing, terminal::takeSize, terminal::giveBackSize)
    }
}

@Composable
private fun ReaderAction(onReader: () -> Unit) {
    IconButton(onClick = onReader) {
        Icon(painterResource(R.drawable.ic_chat), contentDescription = stringResource(R.string.terminal_reader), modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun SizeAction(sizing: Sizing, onTake: () -> Unit, onGiveBack: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    val watching = sizing is Sizing.Watching
    IconButton(
        onClick = {
            haptics.perform(if (watching) Haptic.Expand else Haptic.Collapse)
            if (watching) onTake() else onGiveBack()
        },
    ) {
        Icon(
            painterResource(if (watching) R.drawable.ic_open_in_full_rounded else R.drawable.ic_close_fullscreen),
            contentDescription = stringResource(if (watching) R.string.terminal_take_size else R.string.terminal_give_back_size),
            modifier = Modifier.size(20.dp),
        )
    }
}
