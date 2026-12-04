package com.muzammil.broski.feature.screen

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.design.GlassSurface
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.orb.OrbState
import kotlin.math.abs
import kotlin.math.roundToInt

/** What the canvas asks of the screen. */
internal class ScreenPointer(
    val moveBy: (Float, Float) -> Unit,
    val click: (UByte, Offset?) -> Unit,
    val scroll: (Byte, Byte) -> Unit,
)

/**
 * The Mac's screen, fitted and zoomable: one finger moves the pointer (trackpad) or points (touch),
 * a tap clicks, two quick taps double-click and a hold right-clicks; two fingers scroll, and tapped
 * together right-click; a pinch zooms, and the zoom's chip puts it back.
 */
@Composable
internal fun ScreenCanvas(state: ScreenUiState, pointer: ScreenPointer, naturalScrolling: Boolean, modifier: Modifier = Modifier) {
    val currentState by rememberUpdatedState(state)
    val natural by rememberUpdatedState(naturalScrolling)
    var viewport by remember { mutableStateOf(IntSize.Zero) }
    var zoom by remember { mutableFloatStateOf(1f) }
    var pan by remember { mutableStateOf(Offset.Zero) }
    val view = remember { CanvasView({ currentState }, { viewport }, { zoom }, { zoom = it }, { pan }, { pan = it }) }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(Color.Black)
            .onSizeChanged { viewport = it }
            .pointerInput(Unit) {
                detectTapGestures(
                    onTap = { tap -> view.click(1U, tap, pointer) },
                    onLongPress = { tap -> view.click(4U, tap, pointer) },
                )
            }
            .pointerInput(Unit) { touches(view, pointer) { natural } },
        contentAlignment = Alignment.Center,
    ) {
        val frame = state.frameBitmap
        if (frame == null) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Orb(OrbState.CONNECTING, size = 28.dp)
                Text(stringResource(R.string.screen_connecting), style = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Medium), color = Color.White.copy(alpha = 0.8f))
            }
        } else {
            ScreenFrameSurface(state, frame, zoom, pan)
        }
        ZoomChip(zoom, Modifier.align(Alignment.TopCenter).padding(top = 8.dp)) {
            zoom = 1f
            pan = Offset.Zero
        }
    }
}

/** The canvas's geometry, read and written by its gestures. */
private class CanvasView(
    val state: () -> ScreenUiState,
    val viewport: () -> IntSize,
    val zoom: () -> Float,
    val setZoom: (Float) -> Unit,
    val pan: () -> Offset,
    val setPan: (Offset) -> Unit,
) {
    var pendingScroll = Offset.Zero

    fun click(button: UByte, tap: Offset, pointer: ScreenPointer) {
        val s = state()
        if (s.pointerMode == PointerMode.Trackpad) {
            pointer.click(button, null)
        } else {
            toRemote(tap, viewport(), s, zoom(), pan())?.let { pointer.click(button, it) }
        }
    }

    fun oneFinger(moved: Offset, pointer: ScreenPointer) {
        val s = state()
        when {
            s.pointerMode == PointerMode.Trackpad -> {
                val fitted = fittedRect(viewport(), s.frameWidth, s.frameHeight)
                val scale = if (fitted.width > 0f && s.frameWidth > 0) (s.frameWidth / fitted.width) * 1.15f / zoom().coerceAtLeast(1f) else 1.5f
                pointer.moveBy(moved.x * scale, moved.y * scale)
            }
            zoom() > 1.01f -> setPan(pan() + moved)
        }
    }

    fun pinch(by: Float) {
        val next = (zoom() * by).coerceIn(1f, 5f)
        setZoom(next)
        if (next <= 1.01f) setPan(Offset.Zero)
    }

    /** Points of a two-finger drag turned into the Mac's scroll steps; what does not make a step waits. */
    fun twoFingers(moved: Offset, natural: Boolean, pointer: ScreenPointer) {
        pendingScroll += if (natural) moved else -moved
        val x = (pendingScroll.x / SCROLL_STEP).toInt()
        val y = (pendingScroll.y / SCROLL_STEP).toInt()
        if (x != 0 || y != 0) {
            pointer.scroll(x.coerceIn(-127, 127).toByte(), y.coerceIn(-127, 127).toByte())
            pendingScroll -= Offset(x * SCROLL_STEP, y * SCROLL_STEP)
        }
    }

    private companion object {
        const val SCROLL_STEP = 36f
    }
}

/** One finger moves; two pinch or scroll; two that land and lift together without moving right-click. */
private suspend fun androidx.compose.ui.input.pointer.PointerInputScope.touches(view: CanvasView, pointer: ScreenPointer, natural: () -> Boolean) {
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false)
        var most = 1
        var moved = false
        var twoStarted = 0L
        do {
            val event = awaitPointerEvent()
            val pressed = event.changes.count { it.pressed }
            if (pressed >= 2) {
                if (most < 2) twoStarted = event.changes.first().uptimeMillis
                most = maxOf(most, pressed)
                val zoom = event.calculateZoom()
                val pan = event.calculatePan()
                if (abs(zoom - 1f) > PINCH) {
                    view.pinch(zoom)
                    moved = true
                } else if (pan.getDistance() > 0f) {
                    view.twoFingers(pan, natural(), pointer)
                    if (pan.getDistance() > 1f) moved = true
                }
                event.changes.forEach { it.consume() }
            } else if (pressed == 1 && most == 1) {
                val pan = event.calculatePan()
                if (pan.getDistance() > 0f && (event.changes.first().position - down.position).getDistance() > viewConfiguration.touchSlop) {
                    view.oneFinger(pan, pointer)
                    event.changes.forEach { it.consume() }
                }
            }
        } while (event.changes.any { it.pressed })
        val lifted = currentEvent.changes.firstOrNull()?.uptimeMillis ?: twoStarted
        if (most >= 2 && !moved && lifted - twoStarted < TWO_FINGER_TAP_MS) pointer.click(4U, null)
    }
}

private const val PINCH = 0.02f
private const val TWO_FINGER_TAP_MS = 300L

/** How far it is zoomed, on glass at the top while it is; a tap fits the whole screen again. */
@Composable
private fun ZoomChip(zoom: Float, modifier: Modifier, onReset: () -> Unit) {
    AnimatedVisibility(zoom > 1.01f, modifier, enter = fadeIn(), exit = fadeOut()) {
        val label = stringResource(R.string.screen_zoom_reset)
        GlassSurface(
            CircleShape,
            Modifier.clickable(role = Role.Button, onClick = onReset).semantics { contentDescription = label },
        ) {
            Row(Modifier.padding(horizontal = 14.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(painterResource(R.drawable.ic_compress), contentDescription = null, modifier = Modifier.size(16.dp))
                Text("%.1f×".format(zoom), style = TextStyle(fontSize = 13.sp, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum"))
            }
        }
    }
}

@Composable
private fun ScreenFrameSurface(state: ScreenUiState, frame: ImageBitmap, zoom: Float, pan: Offset) {
    Canvas(modifier = Modifier.fillMaxSize()) {
        if (state.frameVersion < 0L) return@Canvas
        val fitted = fittedRect(IntSize(size.width.roundToInt(), size.height.roundToInt()), state.frameWidth, state.frameHeight)
        val cx = size.width / 2f
        val cy = size.height / 2f
        val dstW = fitted.width * zoom
        val dstH = fitted.height * zoom
        val dstX = cx + (fitted.left - cx) * zoom + pan.x
        val dstY = cy + (fitted.top - cy) * zoom + pan.y
        drawImage(
            image = frame,
            dstOffset = IntOffset(dstX.roundToInt(), dstY.roundToInt()),
            dstSize = IntSize(dstW.roundToInt().coerceAtLeast(1), dstH.roundToInt().coerceAtLeast(1)),
        )
        drawCursor(state, dstX, dstY, dstW, dstH)
    }
}

private fun DrawScope.drawCursor(state: ScreenUiState, dstX: Float, dstY: Float, dstW: Float, dstH: Float) {
    if (state.frameWidth <= 0 || state.frameHeight <= 0) return
    val sx = dstW / state.frameWidth
    val sy = dstH / state.frameHeight
    val curX = dstX + state.cursorPos.x * sx
    val curY = dstY + state.cursorPos.y * sy
    val cursorImg = state.cursorBitmap
    if (cursorImg != null) {
        drawImage(
            image = cursorImg,
            dstOffset = IntOffset((curX - state.cursorHotspot.x * sx).roundToInt(), (curY - state.cursorHotspot.y * sy).roundToInt()),
            dstSize = IntSize((cursorImg.width * sx).roundToInt().coerceAtLeast(18), (cursorImg.height * sy).roundToInt().coerceAtLeast(18)),
        )
    } else {
        drawCircle(color = Color.White, radius = 8f, center = Offset(curX, curY))
        drawCircle(color = Color.Black, radius = 8f, center = Offset(curX, curY), style = Stroke(2f))
    }
}

private data class FitRect(val left: Float, val top: Float, val width: Float, val height: Float)

private fun fittedRect(container: IntSize, frameW: Int, frameH: Int): FitRect {
    if (container.width <= 0 || container.height <= 0 || frameW <= 0 || frameH <= 0) {
        return FitRect(0f, 0f, container.width.toFloat(), container.height.toFloat())
    }
    val cw = container.width.toFloat()
    val ch = container.height.toFloat()
    val aspect = frameW.toFloat() / frameH.toFloat()
    val size = if (aspect > cw / ch) Size(cw, cw / aspect) else Size(ch * aspect, ch)
    return FitRect((cw - size.width) / 2f, (ch - size.height) / 2f, size.width, size.height)
}

private fun toRemote(point: Offset, container: IntSize, state: ScreenUiState, zoom: Float, pan: Offset): Offset? {
    if (state.frameWidth <= 0 || state.frameHeight <= 0) return null
    val fitted = fittedRect(container, state.frameWidth, state.frameHeight)
    if (fitted.width <= 0f || fitted.height <= 0f) return null
    val cx = container.width / 2f
    val cy = container.height / 2f
    val rx = ((point.x - pan.x - cx) / zoom + cx - fitted.left) / fitted.width
    val ry = ((point.y - pan.y - cy) / zoom + cy - fitted.top) / fitted.height
    if (rx !in 0f..1f || ry !in 0f..1f) return null
    return Offset(rx * state.frameWidth, ry * state.frameHeight)
}
