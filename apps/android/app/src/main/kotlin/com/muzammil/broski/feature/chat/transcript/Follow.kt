package com.muzammil.broski.feature.chat.transcript

/**
 * Whether the transcript follows its end, and what arrived while it did not. Only the person's own
 * upward scrolling changes it; rows arriving under a resting finger never detach a follower.
 */
data class Follow(val following: Boolean = true, val unseen: Int = 0) {
    fun dragged(travelledPx: Int, distanceFromEnd: Int, detachPx: Int): Follow =
        if (following && travelledPx > detachPx && distanceFromEnd > detachPx) copy(following = false) else this

    fun settled(distanceFromEnd: Int, followPx: Int): Follow = if (distanceFromEnd <= followPx) Follow() else this

    fun arrived(messages: Int): Follow = if (following || messages == 0) this else copy(unseen = unseen + messages)

    fun jumped(): Follow = Follow()
}

fun newMessages(before: List<ChatRow>, after: List<ChatRow>): Int {
    if (before === after || after.isEmpty()) return 0
    if (before.size == after.size) {
        var sameKeys = true
        for (i in after.indices) {
            if (before[i].key != after[i].key) {
                sameKeys = false
                break
            }
        }
        if (sameKeys) return 0
    }
    val known = HashSet<String>(before.size * 2)
    for (row in before) known.add(row.key)
    var added = 0
    for (row in after) {
        if ((row is ChatRow.User || (row is ChatRow.Text && row.first)) && row.key !in known) {
            added += 1
        }
    }
    return added
}
