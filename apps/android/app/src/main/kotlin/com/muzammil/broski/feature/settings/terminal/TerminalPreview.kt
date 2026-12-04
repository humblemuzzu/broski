package com.muzammil.broski.feature.settings.terminal

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.feature.workspace.terminal.TerminalColors
import com.muzammil.broski.feature.workspace.terminal.TerminalFont
import com.muzammil.broski.feature.workspace.terminal.TerminalRenderer
import com.muzammil.broski.feature.workspace.terminal.TerminalSettings
import com.muzammil.broski.feature.workspace.terminal.current
import com.muzammil.broski.feature.workspace.terminal.load
import com.muzammil.broski.terminal.VtTerminal

private const val ROWS = 5

private val SAMPLE = listOf(
    "\u001b[32msam@studio\u001b[0m:\u001b[34m~/broski\u001b[0m$ git status --short",
    "\u001b[33m M\u001b[0m apps/android/app/Shell.kt",
    "\u001b[31m D\u001b[0m docs/old-notes.md",
    "\u001b[35m->\u001b[0m != => \u001b[1mbold\u001b[0m \u001b[3mitalic\u001b[0m \u001b[36m0x1F\u001b[0m",
    "\u001b[32msam@studio\u001b[0m:\u001b[34m~/broski\u001b[0m$ ",
).joinToString("\r\n")

/**
 * The terminal's settings drawn by the terminal's own renderer, over a few lines a shell would print,
 * so a typeface, size, cursor or theme is judged as the terminal will show it.
 */
@Composable
fun TerminalPreview(settings: TerminalSettings) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val typeface = remember(settings.typeface) { settings.typeface.load(context) }
    val font = remember(typeface, settings.fontSize, density) { TerminalFont(typeface, with(density) { settings.fontSize.sp.toPx() }) }
    val theme = settings.theme.current()
    val vt = remember { VtTerminal(cols = 40, rows = ROWS) }
    DisposableEffect(vt) { onDispose { vt.close() } }
    var width by remember { mutableIntStateOf(0) }
    val screen = remember(theme, settings.cursor, settings.cursorBlinks, font, width) {
        vt.reset()
        vt.resize(font.metrics.grid(width.coerceAtLeast(1), font.metrics.height.toInt() * ROWS).cols, ROWS, font.metrics.reportedWidth, font.metrics.reportedHeight)
        vt.setColors(theme.foreground, theme.background, theme.cursor)
        vt.setPalette(theme.palette)
        vt.setCursorDefault(settings.cursor.style, settings.cursorBlinks)
        vt.write(SAMPLE.toByteArray())
        vt.update()
        vt.screen()
    }
    val colors = TerminalColors(theme.selection, theme.onSelection, theme.cursor, theme.cursorText, settings.improvesContrast)
    val renderer = remember(font, colors) { TerminalRenderer(font, colors) }
    val height = with(density) { (font.metrics.height * ROWS).toDp() }
    val description = stringResource(R.string.terminal_settings_preview)
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = Grouped.margin)
            .clip(Grouped.shape(0, 1))
            .background(Color(theme.background))
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .semantics { contentDescription = description },
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(height)
                .onSizeChanged { width = it.width }
                .drawBehind { drawIntoCanvas { renderer.draw(it.nativeCanvas, screen) } },
        )
    }
}
