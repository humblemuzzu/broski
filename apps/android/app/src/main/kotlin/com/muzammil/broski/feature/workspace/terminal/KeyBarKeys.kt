package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.mono
import com.muzammil.broski.design.perform
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The bar's height, and the side of a key: the 48 dp touch target. */
val KeyBarHeight = 48.dp
private val FillInset = 6.dp
private val FadeWidth = 20.dp
private val CaptionStyle = TextStyle(fontSize = 15.sp, fontWeight = FontWeight.Medium).mono()

/** How a key is held: not at all, on for the next key, or kept on. */
enum class KeyCapState { Idle, Armed, Locked }

/** What a key does when touched: press once on the way down, and, for a repeating one, again and again while held. */
class KeyAction(val repeats: Boolean = false, val delayMs: Long = 0, val everyMs: Long = 0, val press: () -> Unit)

/**
 * A key on the bar's glass: no cap of its own, a soft round fill while pressed or armed, and an
 * inverted one while locked, so the glass reads as one surface of keys.
 */
@Composable
fun KeyButton(
    description: String,
    action: KeyAction,
    haptics: Boolean,
    enabled: Boolean,
    state: KeyCapState = KeyCapState.Idle,
    stateText: String? = null,
    hint: String? = null,
    content: @Composable () -> Unit,
) {
    val feedback = LocalHapticFeedback.current
    val press = rememberUpdatedState(action.press)
    var pressed by remember { mutableStateOf(false) }
    val ink = MaterialTheme.colorScheme.onSurface
    val fill by animateColorAsState(
        when {
            state == KeyCapState.Locked -> MaterialTheme.colorScheme.primary
            state == KeyCapState.Armed -> ink.copy(alpha = 0.2f)
            pressed -> ink.copy(alpha = 0.14f)
            else -> Color.Transparent
        },
        tween(160),
        label = "key fill",
    )
    Box(
        Modifier
            .sizeIn(minWidth = KeyBarHeight, minHeight = KeyBarHeight)
            .alpha(if (enabled) 1f else 0.4f)
            .semantics {
                contentDescription = description
                role = Role.Button
                stateText?.let { stateDescription = it }
                if (!enabled) disabled()
                onClick(label = hint) {
                    press.value()
                    true
                }
            }
            .keyPresses(enabled, action, onDown = {
                pressed = true
                if (haptics) feedback.perform(Haptic.KeyPress)
                press.value()
            }, onUp = { pressed = false }),
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.matchParentSize().padding(FillInset).background(fill, CircleShape))
        val color = if (state == KeyCapState.Locked) MaterialTheme.colorScheme.onPrimary else ink
        CompositionLocalProvider(LocalContentColor provides color) {
            Box(Modifier.padding(horizontal = 4.dp), contentAlignment = Alignment.Center) { content() }
        }
    }
}

/** A key's face: its symbol, or its short name in the terminal's own type. */
@Composable
fun KeyFace(key: KeyBarKey, symbols: Boolean) {
    val caption = key.caption
    if (symbols && key == KeyBarKey.Escape) {
        Text("⎋", style = CaptionStyle.copy(fontSize = 21.sp, fontWeight = FontWeight.Normal), maxLines = 1, softWrap = false)
    } else if (symbols || caption == null) {
        Icon(painterResource(key.icon), contentDescription = null, modifier = Modifier.size(22.dp))
    } else {
        Text(caption, style = CaptionStyle, maxLines = 1, softWrap = false)
    }
}

@Composable
fun CharacterFace(character: String) {
    Text(character, style = CaptionStyle.copy(fontSize = 17.sp, fontWeight = FontWeight.Normal), maxLines = 1, softWrap = false)
}

/** A row that scrolls sideways under fading edges while there is more of it past either one. */
@Composable
fun FadingKeyRow(modifier: Modifier, content: @Composable RowScope.() -> Unit) {
    val scroll = rememberScrollState()
    Row(
        modifier = modifier
            .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
            .drawWithContent {
                drawContent()
                val fade = FadeWidth.toPx()
                if (scroll.canScrollBackward) {
                    drawRect(
                        Brush.horizontalGradient(0f to Color.Transparent, 1f to Color.Black, startX = 0f, endX = fade),
                        size = size.copy(width = fade),
                        blendMode = BlendMode.DstIn,
                    )
                }
                if (scroll.canScrollForward) {
                    drawRect(
                        Brush.horizontalGradient(0f to Color.Black, 1f to Color.Transparent, startX = size.width - fade, endX = size.width),
                        topLeft = Offset(size.width - fade, 0f),
                        blendMode = BlendMode.DstIn,
                    )
                }
            }
            .horizontalScroll(scroll)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        content = content,
    )
}

private fun Modifier.keyPresses(enabled: Boolean, action: KeyAction, onDown: () -> Unit, onUp: () -> Unit): Modifier =
    pointerInput(enabled, action.repeats, action.delayMs, action.everyMs) {
        if (!enabled) return@pointerInput
        coroutineScope {
            awaitEachGesture {
                awaitFirstDown()
                onDown()
                val repeater = if (action.repeats) {
                    launch {
                        delay(action.delayMs)
                        while (true) {
                            action.press()
                            delay(action.everyMs)
                        }
                    }
                } else {
                    null
                }
                waitForUpOrCancellation()
                repeater?.cancel()
                onUp()
            }
        }
    }
