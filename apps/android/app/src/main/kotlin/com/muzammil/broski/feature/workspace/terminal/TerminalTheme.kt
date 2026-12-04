package com.muzammil.broski.feature.workspace.terminal

import android.content.Context
import android.graphics.Typeface
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.luminance
import androidx.core.content.res.ResourcesCompat
import com.muzammil.broski.R

/** The palette of this theme the appearance takes; the whole screen around the grid takes its page too. */
@Composable
fun TerminalThemeChoice.current(): TerminalThemeColors =
    if (MaterialTheme.colorScheme.surface.luminance() < 0.5f) dark else light

/** The face the grid is drawn in: JetBrains Mono from the app, or the system's monospaced or typewriter face. */
fun TerminalTypeface.load(context: Context): Typeface = when (this) {
    TerminalTypeface.JetBrainsMono -> requireNotNull(ResourcesCompat.getFont(context, R.font.jetbrains_mono))
    TerminalTypeface.SystemMono -> Typeface.MONOSPACE
    TerminalTypeface.Typewriter -> Typeface.create("serif-monospace", Typeface.NORMAL)
}
