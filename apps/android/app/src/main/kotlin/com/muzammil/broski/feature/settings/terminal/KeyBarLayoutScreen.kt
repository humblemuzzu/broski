package com.muzammil.broski.feature.settings.terminal

import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import com.muzammil.broski.R
import com.muzammil.broski.app.KeyBarCharactersRoute
import com.muzammil.broski.app.Route
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.IosText
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.settings.FormButtonRow
import com.muzammil.broski.feature.settings.FormFooter
import com.muzammil.broski.feature.settings.FormHeader
import com.muzammil.broski.feature.settings.FormLinkRow
import com.muzammil.broski.feature.settings.FormRow
import com.muzammil.broski.feature.settings.SettingsPage
import com.muzammil.broski.feature.workspace.terminal.KeyBarKey
import com.muzammil.broski.feature.workspace.terminal.KeyBarLayout
import com.muzammil.broski.feature.workspace.terminal.TerminalPreferences
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences
import kotlin.math.roundToInt

/**
 * Settings › Terminal › Key Bar › Layout: each key, ticked to show on the bar, grouped by its
 * section; the sections' order left to right, dragged by their handles; and the characters group.
 */
@Composable
fun KeyBarLayoutScreen(open: (Route) -> Unit, onBack: () -> Unit) {
    val preferences by rememberTerminalPreferences()
    val store = preferences.store
    val layout = preferences.layout
    var confirmingReset by remember { mutableStateOf(false) }
    SettingsPage(stringResource(R.string.key_bar_layout), onBack) {
        layout.order.forEach { section ->
            item(key = "section:${section.name}") {
                FormHeader(stringResource(section.title))
                section.keys.forEachIndexed { index, key ->
                    if (key == KeyBarKey.Characters) {
                        FormLinkRow(index, section.keys.size, stringResource(key.title), { open(KeyBarCharactersRoute) }, detail = charactersSummary(layout))
                    } else {
                        KeyRow(index, section.keys.size, key, layout.shows(key)) { store.setLayout(layout.with(key, it)) }
                    }
                }
            }
        }
        order(layout, store)
        item(key = "reset") {
            FormHeader("")
            FormButtonRow(0, 1, stringResource(R.string.key_bar_reset), { confirmingReset = true }, destructive = true)
        }
    }
    if (confirmingReset) {
        AlertDialog(
            onDismissRequest = { confirmingReset = false },
            title = { Text(stringResource(R.string.key_bar_reset_title)) },
            text = { Text(stringResource(R.string.key_bar_reset_body)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingReset = false
                        store.setLayout(KeyBarLayout.Standard)
                    },
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) { Text(stringResource(R.string.key_bar_reset)) }
            },
            dismissButton = { TextButton(onClick = { confirmingReset = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

@Composable
private fun KeyRow(index: Int, count: Int, key: KeyBarKey, shown: Boolean, onChange: (Boolean) -> Unit) {
    val haptics = LocalHapticFeedback.current
    FormRow(index, count, onClick = {
        haptics.perform(Haptic.PickerStep)
        onChange(!shown)
    }) {
        Icon(painterResource(key.icon), contentDescription = null, modifier = Modifier.size(22.dp))
        Text(stringResource(key.title), style = IosText.body, modifier = Modifier.weight(1f).semantics { selected = shown })
        Icon(painterResource(R.drawable.ic_check), contentDescription = null, modifier = Modifier.size(20.dp).alpha(if (shown) 1f else 0f))
    }
}

/** The sections in the bar's order; a long press on a row picks it up and a drag moves it. */
private fun LazyListScope.order(layout: KeyBarLayout, store: TerminalPreferences) {
    item(key = "order") {
        val haptics = LocalHapticFeedback.current
        var rowHeight by remember { mutableIntStateOf(1) }
        var dragging by remember { mutableIntStateOf(-1) }
        var offset by remember { mutableFloatStateOf(0f) }
        FormHeader(stringResource(R.string.key_bar_order))
        Column {
            layout.order.forEachIndexed { index, section ->
                val lifted = index == dragging
                Column(
                    Modifier
                        .zIndex(if (lifted) 1f else 0f)
                        .offset { IntOffset(0, if (lifted) offset.roundToInt() else 0) }
                        .onSizeChanged { rowHeight = it.height.coerceAtLeast(1) }
                        .pointerInput(layout.order) {
                            detectDragGesturesAfterLongPress(
                                onDragStart = {
                                    haptics.perform(Haptic.PickerStep)
                                    dragging = index
                                    offset = 0f
                                },
                                onDrag = { change, amount ->
                                    change.consume()
                                    offset += amount.y
                                },
                                onDragEnd = {
                                    val target = (dragging + (offset / rowHeight).roundToInt()).coerceIn(0, layout.order.lastIndex)
                                    if (target != dragging) store.setLayout(layout.moved(dragging, target))
                                    dragging = -1
                                    offset = 0f
                                },
                                onDragCancel = {
                                    dragging = -1
                                    offset = 0f
                                },
                            )
                        },
                ) {
                    FormRow(index, layout.order.size) {
                        Icon(painterResource(section.keys[0].icon), contentDescription = null, modifier = Modifier.size(22.dp))
                        Text(stringResource(section.title), style = IosText.body, modifier = Modifier.weight(1f))
                        Icon(painterResource(R.drawable.ic_drag_handle), contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
        FormFooter(stringResource(R.string.key_bar_order_footer))
    }
}

@Composable
private fun charactersSummary(layout: KeyBarLayout): String {
    val total = KeyBarLayout.ALL_CHARACTERS.size
    return when {
        !layout.shows(KeyBarKey.Characters) -> stringResource(R.string.key_bar_characters_hidden)
        layout.expandsCharacters -> stringResource(R.string.key_bar_characters_expanded, layout.characters.size, total)
        else -> stringResource(R.string.key_bar_characters_menu, layout.characters.size, total)
    }
}
