package com.muzammil.broski.feature.workspace.terminal

import android.graphics.Typeface
import android.view.KeyEvent
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.ScrollableState
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberScrollableState
import androidx.compose.foundation.gestures.scrollable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import com.muzammil.broski.R
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.muzammil.broski.design.mono
import com.muzammil.broski.terminal.Screen
import androidx.compose.foundation.layout.wrapContentSize
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.Constraints
import kotlin.math.roundToInt
import kotlinx.coroutines.delay

/** What the terminal canvas reports back to its screen. */
class TerminalCanvasCallbacks(val onFontSize: (Float) -> Unit, val onSelected: () -> Unit)

/**
 * The terminal on screen: its grid drawn from the emulator, sized to the space it has (sent to the
 * Mac once a resize settles) or to another screen's grid, and the input to it: the keyboard while
 * focused (its focus told to the terminal), a tap to raise it, a long press then drag to select, a
 * vertical drag through the scrollback, a pinch for the font size.
 */
@Composable
fun TerminalCanvas(
    terminal: TerminalViewModel,
    keyboard: TerminalKeyboard,
    typeface: Typeface,
    settings: TerminalSettings,
    callbacks: TerminalCanvasCallbacks,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val fontSize = settings.fontSize
    val font = remember(typeface, fontSize, density) { TerminalFont(typeface, with(density) { fontSize.sp.toPx() }) }
    val renderer = rememberRenderer(terminal, font, settings)
    val screen = terminal.screen.collectAsStateWithLifecycle()
    val sizing by terminal.sizing.collectAsStateWithLifecycle()
    val cursorLit = rememberCursorBeat(screen.value.cursor.blinking, screen.value)
    var viewSize by remember { mutableStateOf(IntSize.Zero) }
    LaunchedEffect(viewSize, font) {
        if (viewSize == IntSize.Zero) return@LaunchedEffect
        val grid = font.metrics.grid(viewSize.width, viewSize.height)
        terminal.resize(TerminalSize(grid.cols, grid.rows, font.metrics.reportedWidth, font.metrics.reportedHeight))
    }
    val scale = rememberUpdatedState((sizing as? Sizing.Watching)?.let { font.metrics.fit(it.cols, it.rows, viewSize.width, viewSize.height) } ?: 1f)
    val focused = remember { mutableStateOf(false) }
    val scroll = rememberRowScroll(terminal, font.metrics, scale)
    val haptics = LocalHapticFeedback.current
    val label = stringResource(R.string.terminal_title)
    Box(
        modifier
            // The renderer fills its whole canvas with the background: unclipped, that hides the notes above it.
            .clipToBounds()
            .onSizeChanged { viewSize = it }
            .semantics {
                contentDescription = label
                text = AnnotatedString(screen.value.visibleText())
            }
            .terminalInput(keyboard, keyboard.showRequests)
            .focusRequester(keyboard.focus)
            .reportFocus(focused, terminal::focus)
            .hardwareKeys(keyboard)
            .focusable()
            .pointerInput(font) {
                detectTapGestures(onLongPress = {}) { keyboard.showKeyboard() }
            }
            .selection(terminal, font.metrics, scale, screen, haptics, callbacks.onSelected)
            .scrollable(scroll, Orientation.Vertical)
            .pinch { scale -> callbacks.onFontSize((fontSize * scale).coerceIn(TerminalFontSizes)) },
    ) {
        Box(Modifier.grid(sizing, screen.value, font.metrics, scale.value).drawBehind { drawIntoCanvas { renderer.draw(it.nativeCanvas, screen.value, cursorLit.value) } }) {
            Composing(keyboard.composing, screen.value, font.metrics)
        }
    }
}

/**
 * While another screen sets the grid, it is drawn at the phone's cells and scaled down to fit, never
 * reflowed; the touches on it are scaled back to its cells. While the phone sets it, it fills the box.
 */
private fun Modifier.grid(sizing: Sizing, screen: Screen, metrics: CellMetrics, scale: Float): Modifier {
    if (sizing !is Sizing.Watching) return fillMaxSize()
    return wrapContentSize(Alignment.TopStart, unbounded = true)
        .layout { measurable, _ ->
            val width = (screen.cols * metrics.width).roundToInt()
            val height = (screen.rows * metrics.height).roundToInt()
            val placeable = measurable.measure(Constraints.fixed(width, height))
            layout(width, height) { placeable.place(0, 0) }
        }
        .graphicsLayer {
            scaleX = scale
            scaleY = scale
            transformOrigin = TransformOrigin(0f, 0f)
        }
}

/** Only changes reach the terminal: a canvas that never had focus has nothing to say. */
private fun Modifier.reportFocus(focused: MutableState<Boolean>, onChange: (Boolean) -> Unit): Modifier = onFocusChanged { state ->
    if (state.isFocused != focused.value) {
        focused.value = state.isFocused
        onChange(state.isFocused)
    }
}

@Composable
private fun rememberRenderer(terminal: TerminalViewModel, font: TerminalFont, settings: TerminalSettings): TerminalRenderer {
    val theme = settings.theme.current()
    LaunchedEffect(theme) { terminal.setTheme(theme) }
    LaunchedEffect(settings.cursor, settings.cursorBlinks) { terminal.setCursor(settings.cursor, settings.cursorBlinks) }
    val colors = TerminalColors(
        selection = theme.selection,
        onSelection = theme.onSelection,
        cursor = theme.cursor,
        cursorText = theme.cursorText,
        improvesContrast = settings.improvesContrast,
    )
    return remember(font, colors) { TerminalRenderer(font, colors) }
}

/**
 * A blinking cursor's beat: lit, then dark, every [BLINK_MS]; any change on screen (a key, output)
 * starts it lit again, as a desktop terminal does.
 */
@Composable
private fun rememberCursorBeat(blinking: Boolean, screen: Screen): State<Boolean> {
    val lit = remember { mutableStateOf(true) }
    LaunchedEffect(blinking, screen) {
        lit.value = true
        while (blinking) {
            delay(BLINK_MS)
            lit.value = !lit.value
        }
    }
    return lit
}

private const val BLINK_MS = 530L

/** A drag through the scrollback a whole row at a time, with fling; up the screen is back in time. */
@Composable
private fun rememberRowScroll(terminal: TerminalViewModel, metrics: CellMetrics, scale: State<Float>): ScrollableState {
    var pending by remember { mutableFloatStateOf(0f) }
    return rememberScrollableState { delta ->
        pending += delta
        val row = metrics.height * scale.value
        val rows = (pending / row).toInt()
        if (rows != 0) {
            terminal.scroll(-rows)
            pending -= rows * row
        }
        delta
    }
}

private fun Modifier.selection(
    terminal: TerminalViewModel,
    metrics: CellMetrics,
    scale: State<Float>,
    screen: State<Screen>,
    haptics: HapticFeedback,
    onSelected: () -> Unit,
): Modifier = pointerInput(metrics) {
    var anchor = 0 to 0
    fun grid() = GridSize(screen.value.cols.coerceAtLeast(1), screen.value.rows.coerceAtLeast(1))
    detectDragGesturesAfterLongPress(
        onDragStart = { offset ->
            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            anchor = metrics.cellAt(offset.x / scale.value, offset.y / scale.value, grid())
            terminal.selectWord(anchor.first, anchor.second)
        },
        onDrag = { change, _ ->
            val (col, row) = metrics.cellAt(change.position.x / scale.value, change.position.y / scale.value, grid())
            val forward = row > anchor.second || (row == anchor.second && col >= anchor.first)
            if (forward) terminal.select(anchor.first, anchor.second, col, row) else terminal.select(col, row, anchor.first, anchor.second)
        },
        onDragEnd = onSelected,
    )
}

private fun Modifier.hardwareKeys(keyboard: TerminalKeyboard): Modifier = onPreviewKeyEvent { event ->
    val input = event.nativeKeyEvent.takeIf { it.action == KeyEvent.ACTION_DOWN }?.let(::keyInput)
    input?.let(keyboard::press)
    input != null
}

/** Two fingers apart or together; the scale is reported once they lift. */
private fun Modifier.pinch(onScale: (Float) -> Unit): Modifier = pointerInput(Unit) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false)
        var scale = 1f
        do {
            val event = awaitPointerEvent()
            if (event.changes.size >= 2) {
                scale *= event.calculateZoom()
                event.changes.forEach { it.consume() }
            }
        } while (event.changes.any { it.pressed })
        if (scale != 1f) onScale(scale)
    }
}

/** What the screen shows, line by line, as TalkBack reads it out. */
private fun Screen.visibleText(): String = (0 until rows).joinToString("\n") { line(it) }.trimEnd()

/** The IME's composing text, drawn at the cursor until it is committed. */
@Composable
private fun Composing(text: String, screen: Screen, metrics: CellMetrics) {
    if (text.isEmpty()) return
    val cursor = screen.cursor
    Text(
        text,
        style = MaterialTheme.typography.bodyMedium.mono(),
        textDecoration = TextDecoration.Underline,
        color = MaterialTheme.colorScheme.onPrimaryContainer,
        modifier = Modifier
            .offset { IntOffset((cursor.col * metrics.width).toInt(), (cursor.row * metrics.height).toInt()) }
            .background(MaterialTheme.colorScheme.primaryContainer),
    )
}
