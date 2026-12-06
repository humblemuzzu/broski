package com.muzammil.broski.feature.workspace.terminal

/** Where a terminal screen's terminal stands, as its transport tells it. */
sealed interface TerminalState {
    /** Attached, and nothing heard from the terminal yet. */
    data object Opening : TerminalState

    data object Live : TerminalState

    data class Exited(val exitCode: Long?, val signal: String?, val signalNumber: Int? = null) : TerminalState

    /** Closed on purpose, here or on the Mac. */
    data object Closed : TerminalState

    /** The channel went away and the terminal attaches again: nothing typed reaches it meanwhile. */
    data object Reconnecting : TerminalState

    /** The app that ran it on the Mac went away. */
    data object ProviderGone : TerminalState

    /** The Mac cannot stream this terminal to a phone. */
    data object Unsupported : TerminalState

    data class Failed(val message: String?) : TerminalState
}

/** What the screen asks of the terminal's size: cells, and each cell's pixels. */
data class TerminalSize(val cols: Int, val rows: Int, val cellWidth: Int, val cellHeight: Int)

/** Who sets the terminal's grid: this phone, or another screen whose grid the phone shows scaled down. */
sealed interface Sizing {
    data object Phone : Sizing

    data class Watching(val cols: Int, val rows: Int) : Sizing
}
