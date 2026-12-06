package com.muzammil.broski.feature.workspace.terminal

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.muzammil.broski.terminal.Key
import com.muzammil.broski.terminal.Mods
import com.muzammil.broski.terminal.Screen
import com.muzammil.broski.terminal.VtTerminal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import uniffi.broski_core.ClientException

sealed interface TerminalState {
    /** Attached, and nothing heard from the terminal yet. */
    data object Opening : TerminalState

    data object Live : TerminalState

    data class Exited(val exitCode: Long?, val signal: String?, val signalNumber: Int? = null) : TerminalState

    /** Closed on purpose, here or on the Mac. */
    data object Closed : TerminalState

    /** The app that ran it on the Mac went away. */
    data object ProviderGone : TerminalState

    data class Failed(val message: String?) : TerminalState
}

/** What the screen asks of the terminal's size: cells, and each cell's pixels. */
data class TerminalSize(val cols: Int, val rows: Int, val cellWidth: Int, val cellHeight: Int)

/** Who sets the terminal's grid: this phone, or another screen whose grid the phone shows scaled down. */
sealed interface Sizing {
    data object Phone : Sizing

    data class Watching(val cols: Int, val rows: Int) : Sizing
}

/**
 * One terminal of a Mac on the phone: its bytes pumped into libghostty-vt, frames out of it at most
 * [FRAME_MS] apart, and keys, pastes and sizes back in the order they were made, through whichever
 * [TerminalTransport] carries it. The emulator lives on one thread; the transport lives exactly as
 * long as this model (mobile-packaging.md §1).
 */
@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
class TerminalViewModel(open: () -> TerminalTransport) : ViewModel() {
    private val engine = Dispatchers.Default.limitedParallelism(1)
    private val vt = VtTerminal(INITIAL_COLS, INITIAL_ROWS)
    private val outgoing = Channel<Outgoing>(Channel.UNLIMITED)
    private val redraw = Channel<Unit>(Channel.CONFLATED)
    private val phoneSize = MutableStateFlow<TerminalSize?>(null)

    /** The grid the Mac last said the bytes are drawn at; the phone's own while it never says. Engine only. */
    private var hostGrid: GridSize? = null

    /** What is left of the history the last reset announced. Engine only. */
    private var history = 0

    private val mutableScreen = MutableStateFlow(Screen.Empty)
    val screen: StateFlow<Screen> = mutableScreen.asStateFlow()
    private val mutableState = MutableStateFlow<TerminalState>(TerminalState.Opening)
    val state: StateFlow<TerminalState> = mutableState.asStateFlow()
    private val mutableSizing = MutableStateFlow<Sizing>(Sizing.Phone)
    val sizing: StateFlow<Sizing> = mutableSizing.asStateFlow()
    private val mutableTitle = MutableStateFlow<String?>(null)

    /** The program's own title for its terminal, when its transport tells it. */
    val title: StateFlow<String?> = mutableTitle.asStateFlow()
    private val mutableRefusal = MutableStateFlow<SendRefusal?>(null)

    /** Why the last prompt was not taken, until the next one is. */
    val refusal: StateFlow<SendRefusal?> = mutableRefusal.asStateFlow()

    private val transport: TerminalTransport? = try {
        open()
    } catch (error: ClientException) {
        mutableState.value = TerminalState.Failed(error.message)
        null
    }

    /** Whether another screen may set the size, so the screen says who does. */
    val sharesSize: Boolean = transport?.sharesSize == true

    init {
        transport?.let { attached ->
            viewModelScope.launch(engine) { pump(attached) }
            viewModelScope.launch { attached.run() }
            viewModelScope.launch { deliver(attached) }
            viewModelScope.launch {
                delay(OPENING_MS)
                mutableState.compareAndSet(TerminalState.Opening, TerminalState.Live)
            }
            viewModelScope.launch {
                phoneSize.filterNotNull().distinctUntilChanged().debounce(RESIZE_PAUSE_MS).collect { applyPhoneSize(attached, it) }
            }
        }
        viewModelScope.launch(engine) { draw() }
    }

    /** A new theme changes how every row looks, not only the rows the program touched: a whole new frame. */
    fun setTheme(colors: TerminalThemeColors) = onEngine {
        vt.setColors(colors.foreground, colors.background, colors.cursor)
        vt.setPalette(colors.palette)
        vt.update()
        mutableScreen.value = vt.screen()
    }

    /** The cursor programs get until they ask for another. */
    fun setCursor(cursor: TerminalCursor, blinks: Boolean) = onEngine {
        vt.setCursorDefault(cursor.style, blinks)
        redraw.trySend(Unit)
    }

    /** The grid the phone's canvas has room for. */
    fun resize(next: TerminalSize) {
        phoneSize.value = next
    }

    /** What the keyboard typed: text as UTF-8, a newline as the Enter key. */
    fun type(text: String) = onEngine {
        text.split('\n').forEachIndexed { index, part ->
            if (index > 0) emit(vt.encode(Key.Enter))
            if (part.isNotEmpty()) emit(part.toByteArray())
        }
    }

    fun key(key: Key, mods: Int, text: String? = null, unshifted: Int = 0) = onEngine {
        emit(vt.encode(key, mods, text, unshifted))
    }

    fun paste(text: String) = onEngine { emit(vt.paste(text)) }

    suspend fun isPasteSafe(text: String): Boolean = withContext(engine) { vt.isPasteSafe(text) }

    /** The keyboard's focus came to the terminal or left it; coming takes the size from another screen. */
    fun focus(focused: Boolean) {
        val attached = transport ?: return
        attached.focus(focused)
        if (focused && sizing.value is Sizing.Watching) takeSize()
    }

    /** The phone's grid goes first, so the claim carries it. */
    fun takeSize() {
        val attached = transport ?: return
        viewModelScope.launch {
            phoneSize.value?.let { attached.resize(it) }
            attached.claim(true)
        }
    }

    fun giveBackSize() {
        val attached = transport ?: return
        viewModelScope.launch { attached.claim(false) }
    }

    /** A prompt from the prompt bar; `true` once the Mac took it, so the bar lets go of the draft. */
    suspend fun send(text: String): Boolean {
        val attached = transport ?: return false
        return viewModelScope.async {
            if (sizing.value is Sizing.Watching) {
                phoneSize.value?.let { attached.resize(it) }
                attached.claim(true)
            }
            when (val outcome = attached.send(text)) {
                SendOutcome.Sent -> Unit
                SendOutcome.TypeIt -> withContext(engine) {
                    emit(vt.paste(text))
                    emit(vt.encode(Key.Enter))
                }
                is SendOutcome.Refused -> {
                    mutableRefusal.value = outcome.refusal
                    return@async false
                }
            }
            mutableRefusal.value = null
            true
        }.await()
    }

    /** The program's own stop where its transport has one, else Ctrl+C. */
    fun interrupt() {
        val attached = transport ?: return
        viewModelScope.launch {
            if (!attached.interrupt()) withContext(engine) { emit(vt.encode(Key.C, Mods.CTRL)) }
        }
    }

    fun scroll(rows: Int) = onEngine {
        vt.scroll(rows)
        redraw.trySend(Unit)
    }

    fun select(startCol: Int, startRow: Int, endCol: Int, endRow: Int) = onEngine {
        vt.select(startCol, startRow, endCol, endRow)
        redraw.trySend(Unit)
    }

    fun selectWord(col: Int, row: Int) = onEngine {
        vt.selectWord(col, row)
        redraw.trySend(Unit)
    }

    /** The selection's text, which ends the selection. */
    suspend fun takeSelection(): String? = withContext(engine) {
        vt.selectedText().also {
            vt.clearSelection()
            redraw.trySend(Unit)
        }
    }

    /** Empties the screen and scrollback the phone shows, then asks the program to draw itself again (⌃L). */
    fun clearScreen() = onEngine {
        vt.write(CLEAR_ALL.toByteArray())
        emit(vt.encode(Key.L, Mods.CTRL))
    }

    /** Starts the phone's emulator over, as if new, then asks the program to draw itself again (⌃L). */
    fun resetScreen() = onEngine {
        vt.reset()
        emit(vt.encode(Key.L, Mods.CTRL))
    }

    fun scrollToBottom() = onEngine {
        vt.scrollToBottom()
        redraw.trySend(Unit)
    }

    fun clearSelection() = onEngine {
        vt.clearSelection()
        redraw.trySend(Unit)
    }

    /** The screen and its scrollback as text, as the emulator holds it. */
    suspend fun text(): String = withContext(engine) { vt.text() }

    private fun onEngine(block: suspend () -> Unit) {
        viewModelScope.launch(engine) { block() }
    }

    /** Typing goes to the program and brings the view back to the bottom, as on a desktop terminal. */
    private fun emit(bytes: ByteArray) {
        if (bytes.isEmpty()) return
        vt.scrollToBottom()
        vt.clearSelection()
        outgoing.trySend(Outgoing(bytes, answer = false))
        redraw.trySend(Unit)
    }

    private suspend fun pump(transport: TerminalTransport) {
        while (true) {
            val event = transport.next() ?: break
            if (event !is TerminalEvent.Title) mutableState.compareAndSet(TerminalState.Opening, TerminalState.Live)
            when (event) {
                is TerminalEvent.Output -> write(event.data)
                is TerminalEvent.Reset -> {
                    vt.reset()
                    history = event.historyBytes
                }
                is TerminalEvent.Size -> showSize(event)
                is TerminalEvent.Title -> mutableTitle.value = event.title
                is TerminalEvent.Ended -> mutableState.value = event.state
            }
            redraw.trySend(Unit)
        }
    }

    /**
     * History is never answered: a query in it was asked long ago, and its answer would reach the
     * live program as stray input (plan §4.3). Only the bytes past it are answered.
     */
    private fun write(data: ByteArray) {
        val past = minOf(history, data.size)
        if (past > 0) {
            vt.write(data.copyOfRange(0, past))
            history -= past
        }
        if (past == data.size) return
        val answer = vt.write(if (past == 0) data else data.copyOfRange(past, data.size))
        if (answer.isNotEmpty()) outgoing.trySend(Outgoing(answer, answer = true))
    }

    /** The Mac's grid holds for every byte after it, whoever leads it; the phone's cells draw it. */
    private fun showSize(size: TerminalEvent.Size) {
        val grid = GridSize(size.cols.coerceAtLeast(1), size.rows.coerceAtLeast(1))
        hostGrid = grid
        resizeEmulator(grid)
        mutableSizing.value = if (size.leads) Sizing.Phone else Sizing.Watching(grid.cols, grid.rows)
    }

    private fun resizeEmulator(grid: GridSize) {
        val cells = phoneSize.value
        vt.resize(grid.cols, grid.rows, cells?.cellWidth ?: 1, cells?.cellHeight ?: 1)
    }

    private suspend fun draw() {
        for (signal in redraw) {
            if (vt.update()) mutableScreen.value = vt.screen()
            delay(FRAME_MS)
        }
    }

    /** Sends what was typed and what the emulator answered in order, waiting bytes of one kind joined. */
    private suspend fun deliver(transport: TerminalTransport) {
        var next = outgoing.receive()
        while (true) {
            var batch = next.bytes
            var following = outgoing.tryReceive().getOrNull()
            while (following != null && following.answer == next.answer && batch.size < MAX_BATCH_BYTES) {
                batch += following.bytes
                following = outgoing.tryReceive().getOrNull()
            }
            if (next.answer) transport.answer(batch) else transport.type(batch)
            next = following ?: outgoing.receive()
        }
    }

    /** The emulator takes the phone's grid unless the Mac said its own; the Mac hears the phone's either way. */
    private suspend fun applyPhoneSize(transport: TerminalTransport, next: TerminalSize) {
        withContext(engine) {
            resizeEmulator(hostGrid ?: GridSize(next.cols, next.rows))
            redraw.trySend(Unit)
        }
        transport.resize(next)
    }

    /** The emulator and the transport close once every task that uses them has ended. */
    override fun onCleared() {
        val work = viewModelScope.coroutineContext.job
        CoroutineScope(engine).launch {
            work.join()
            transport?.close()
            vt.close()
        }
    }

    private class Outgoing(val bytes: ByteArray, val answer: Boolean)

    private companion object {
        /** Home, erase the screen, erase the scrollback. */
        const val CLEAR_ALL = "\u001b[H\u001b[2J\u001b[3J"
        const val INITIAL_COLS = 80
        const val INITIAL_ROWS = 24
        const val FRAME_MS = 16L
        const val RESIZE_PAUSE_MS = 150L
        const val MAX_BATCH_BYTES = 65_536

        /** A terminal that prints nothing is live all the same once this has passed. */
        const val OPENING_MS = 1_500L
    }
}
