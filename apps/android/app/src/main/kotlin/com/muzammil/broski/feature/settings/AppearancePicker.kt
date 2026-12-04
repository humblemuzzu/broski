package com.muzammil.broski.feature.settings

import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.muzammil.broski.core.settings.Appearance
import com.muzammil.broski.design.IosText

/**
 * Light, dark or the system's, each shown as a small phone in that look: the chosen one ringed in
 * ink, its name under it. Matches the iOS picker.
 */
@Composable
fun AppearancePicker(selection: Appearance, label: @Composable (Appearance) -> String, onSelect: (Appearance) -> Unit) {
    val haptics = LocalHapticFeedback.current
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Appearance.entries.forEach { option ->
            val selected = option == selection
            Column(
                Modifier
                    .weight(1f)
                    .selectable(selected, role = Role.RadioButton) {
                        if (!selected) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        onSelect(option)
                    },
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PhoneThumbnail(option, selected)
                Text(
                    label(option),
                    style = IosText.subheadline.copy(fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal),
                    color = if (selected) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun PhoneThumbnail(appearance: Appearance, selected: Boolean) {
    val ring by animateColorAsState(if (selected) MaterialTheme.colorScheme.onSurface else Color.Transparent, label = "appearance ring")
    val screen = RoundedCornerShape(14.dp)
    Box(Modifier.border(2.5.dp, ring, RoundedCornerShape(18.dp)).padding(4.dp)) {
        Box(
            Modifier
                .size(66.dp, 116.dp)
                .clip(screen)
                .border(0.5.dp, MaterialTheme.colorScheme.onSurface.copy(alpha = 0.14f), screen),
        ) {
            when (appearance) {
                Appearance.Light -> MiniScreen(dark = false)
                Appearance.Dark -> MiniScreen(dark = true)
                Appearance.System -> {
                    MiniScreen(dark = false)
                    Box(Modifier.fillMaxSize().clip(LowerRightHalf)) { MiniScreen(dark = true) }
                }
            }
        }
    }
}

@Composable
private fun MiniScreen(dark: Boolean) {
    val page = if (dark) Color(0xFF121212) else Color(0xFFFAFAFA)
    val ink = if (dark) Color.White else Color.Black
    Column(
        Modifier.fillMaxSize().background(page).padding(start = 7.dp, end = 7.dp, top = 12.dp, bottom = 7.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(Modifier.padding(bottom = 3.dp).size(26.dp, 4.dp).clip(CircleShape).background(ink.copy(alpha = 0.85f)))
        repeat(3) { index ->
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(16.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .background(ink.copy(alpha = if (dark) 0.12f else 0.07f))
                    .padding(start = 6.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                Box(Modifier.size((28 - index * 5).dp, 3.dp).clip(CircleShape).background(ink.copy(alpha = 0.5f)))
            }
        }
        Spacer(Modifier.weight(1f))
        Box(Modifier.fillMaxWidth().height(12.dp).clip(CircleShape).background(ink.copy(alpha = if (dark) 0.16f else 0.1f)))
    }
}

private object LowerRightHalf : Shape {
    override fun createOutline(size: Size, layoutDirection: LayoutDirection, density: Density): Outline =
        Outline.Generic(
            Path().apply {
                moveTo(size.width, 0f)
                lineTo(size.width, size.height)
                lineTo(0f, size.height)
                close()
            },
        )
}
