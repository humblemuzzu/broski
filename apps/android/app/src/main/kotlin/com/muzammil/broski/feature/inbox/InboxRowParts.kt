package com.muzammil.broski.feature.inbox

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muzammil.broski.R
import com.muzammil.broski.design.BroskiTheme
import com.muzammil.broski.design.Dot
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.orb.OrbState
import com.muzammil.broski.design.shortAge
import uniffi.broski_core.InboxState

/** A row whose Mac cannot be reached, or known only from the cached inbox, stays listed this faint. */
internal const val OFFLINE_ALPHA = 0.5f

/** Where the hairline between rows starts: under the title, past the mark. */
private val SEPARATOR_INSET = 16.dp + 22.dp + 12.dp

/** A row's place in its section's rounded group, with the hairline above every row but the first. */
@Composable
fun InboxCard(index: Int, count: Int, modifier: Modifier = Modifier, content: @Composable BoxScope.() -> Unit) {
    Box(
        modifier
            .fillMaxWidth()
            .padding(horizontal = Grouped.margin)
            .clip(Grouped.shape(index, count))
            .background(Grouped.card),
    ) {
        content()
        if (index > 0) {
            HorizontalDivider(
                modifier = Modifier.align(Alignment.TopStart).padding(start = SEPARATOR_INSET),
                thickness = 0.5.dp,
                color = MaterialTheme.colorScheme.outlineVariant,
            )
        }
    }
}

/** The small marks after a row's title: what the person set on it, and that a Mac terminal runs it. */
class RowMarks(val pinned: Boolean = false, val muted: Boolean = false, val terminal: Boolean = false)

/** What one inbox row shows, whatever it lists. */
class InboxLineLook(
    val title: String,
    /** The second line and its colour: what is asked of the person, or why the Mac cannot be reached. */
    val detail: Pair<String, Color>?,
    val marks: RowMarks,
    val at: Long,
    val state: InboxState,
    /** Done because its agent failed: its dot says so. */
    val failed: Boolean = false,
)

/**
 * Every inbox row alike: a mark, the title on one line, the marks, how long ago, and the state in a
 * column of its own (a dot for needs you and done, the orb while working), so the ages line up down
 * the list.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun InboxLine(look: InboxLineLook, onClick: () -> Unit, onLongClick: (() -> Unit)?, modifier: Modifier, mark: @Composable () -> Unit) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .heightIn(min = 52.dp)
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        mark()
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(look.title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            look.detail?.let { (words, color) ->
                Text(words, color = color, fontSize = 13.sp, lineHeight = 17.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        Marks(look.marks)
        Text(
            shortAge(look.at),
            style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Box(Modifier.width(18.dp), contentAlignment = Alignment.Center) { StateMark(look.state, look.failed) }
    }
}

@Composable
private fun Marks(marks: RowMarks) {
    if (!marks.pinned && !marks.muted && !marks.terminal) return
    Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
        val tint = MaterialTheme.colorScheme.onSurfaceVariant
        if (marks.terminal) Icon(painterResource(R.drawable.ic_terminal), contentDescription = null, tint = tint, modifier = Modifier.size(12.dp))
        if (marks.pinned) Icon(painterResource(R.drawable.ic_keep), contentDescription = null, tint = tint, modifier = Modifier.size(12.dp))
        if (marks.muted) Icon(painterResource(R.drawable.ic_notifications_off), contentDescription = null, tint = tint, modifier = Modifier.size(12.dp))
    }
}

@Composable
private fun StateMark(state: InboxState, failed: Boolean) {
    when (state) {
        InboxState.NEEDS_YOU -> Dot(BroskiTheme.semantic.needsYou)
        InboxState.WORKING -> Orb(OrbState.WORKING, size = 18.dp)
        InboxState.DONE -> Dot(if (failed) MaterialTheme.colorScheme.error else BroskiTheme.semantic.done)
        InboxState.IDLE -> Unit
    }
}
