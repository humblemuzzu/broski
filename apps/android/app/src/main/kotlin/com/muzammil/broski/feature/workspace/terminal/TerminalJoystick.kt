package com.muzammil.broski.feature.workspace.terminal

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.muzammil.broski.R
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.perform
import com.muzammil.broski.terminal.Key
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * The arrow keys under one thumb: drag from the pad toward a direction and its arrow is pressed
 * once, then, held past the delay, again at the direction's interval; sliding round to another
 * direction switches the arrow without lifting. The pad leans the way it is pushed.
 */
@Composable
fun TerminalJoystick(feel: KeyBarFeel, enabled: Boolean, press: (Key) -> Unit) {
    val feedback = LocalHapticFeedback.current
    val send = rememberUpdatedState(press)
    var direction by remember { mutableStateOf<Key?>(null) }
    val lean = remember { Animatable(Offset.Zero, Offset.VectorConverter) }
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val threshold = with(density) { 10.dp.toPx() }
    val reach = with(density) { 5.dp.toPx() }
    LaunchedEffect(direction) {
        val key = direction ?: return@LaunchedEffect
        if (feel.haptics) feedback.perform(Haptic.KeyPress)
        send.value(key)
        delay((feel.repeatDelay * 1000).toLong())
        val every = if (key == Key.ArrowUp || key == Key.ArrowDown) feel.verticalInterval else feel.horizontalInterval
        while (true) {
            send.value(key)
            delay((every * 1000).toLong())
        }
    }
    val ink = MaterialTheme.colorScheme.onSurface
    val left = stringResource(R.string.terminal_key_left)
    val right = stringResource(R.string.terminal_key_right)
    val up = stringResource(R.string.terminal_key_up)
    val down = stringResource(R.string.terminal_key_down)
    val label = stringResource(R.string.terminal_arrow_pad)
    val hint = stringResource(R.string.terminal_arrow_pad_hint)
    Box(
        Modifier
            .size(KeyBarHeight)
            .semantics {
                contentDescription = "$label. $hint"
                customActions = listOf(
                    CustomAccessibilityAction(up) { send.value(Key.ArrowUp); true },
                    CustomAccessibilityAction(down) { send.value(Key.ArrowDown); true },
                    CustomAccessibilityAction(left) { send.value(Key.ArrowLeft); true },
                    CustomAccessibilityAction(right) { send.value(Key.ArrowRight); true },
                )
            }
            .pointerInput(enabled) {
                if (!enabled) return@pointerInput
                awaitEachGesture {
                    val start = awaitFirstDown().position
                    while (true) {
                        val event = awaitPointerEvent()
                        val change = event.changes.firstOrNull() ?: break
                        if (!change.pressed) break
                        val move = change.position - start
                        val distance = sqrt(move.x * move.x + move.y * move.y)
                        scope.launch { lean.snapTo(if (distance > 0) move / distance * minOf(distance, reach) else Offset.Zero) }
                        if (distance >= threshold) {
                            val picked = if (abs(move.x) > abs(move.y)) {
                                if (move.x > 0) Key.ArrowRight else Key.ArrowLeft
                            } else {
                                if (move.y > 0) Key.ArrowDown else Key.ArrowUp
                            }
                            if (picked != direction) direction = picked
                        }
                        change.consume()
                    }
                    direction = null
                    scope.launch { lean.animateTo(Offset.Zero, tween(200)) }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .padding(6.dp)
                .size(KeyBarHeight - 12.dp)
                .background(if (direction != null) ink.copy(alpha = 0.14f) else Color.Transparent, CircleShape),
        )
        Icon(
            painterResource(R.drawable.ic_gamepad),
            contentDescription = null,
            tint = ink,
            modifier = Modifier.size(22.dp).offset { IntOffset(lean.value.x.roundToInt(), lean.value.y.roundToInt()) },
        )
    }
}
