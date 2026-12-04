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

/** Each line as runs of an SGR style and the text drawn in it. */
private val SAMPLE = listOf(
    listOf("32" to "sam@studio", "0" to ":", "34" to "~", "0" to "$ git status -s"),
    listOf("33" to " M", "0" to " apps/android/app/Shell.kt"),
    listOf("31" to " D", "0" to " docs/old-notes.md"),
    listOf("35" to "->", "0" to " != => ", "1" to "bold", "0" to " ", "3" to "italic", "0" to " ", "36" to "0x1F"),
    listOf("32" to "sam@studio", "0" to ":", "34" to "~", "0" to "$ "),
)

/** The sample cut to [columns] rather than wrapped, so all its lines show at any size. */
private fun sample(columns: Int): String = SAMPLE.joinToString("\r\n") { runs ->
    var room = columns.coerceAtLeast(1)
    buildString {
        for ((style, text) in runs) {
            if (room == 0) break
            append("\u001b[${style}m").append(text.take(room))
            room -= minOf(room, text.length)
        }
        append("\u001b[0m")
    }
}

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
        val columns = font.metrics.grid(width.coerceAtLeast(1), font.metrics.height.toInt() * ROWS).cols
        vt.resize(columns, ROWS, font.metrics.reportedWidth, font.metrics.reportedHeight)
        vt.setColors(theme.foreground, theme.background, theme.cursor)
        vt.setPalette(theme.palette)
        vt.setCursorDefault(settings.cursor.style, settings.cursorBlinks)
        vt.write(sample(columns).toByteArray())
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
