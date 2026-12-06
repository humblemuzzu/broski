package com.muzammil.broski

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.test.platform.app.InstrumentationRegistry
import com.muzammil.broski.app.BroskiApplication
import com.muzammil.broski.core.settings.Appearance
import com.muzammil.broski.feature.workspace.lastComponent
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals

/**
 * The Terminals tab against the machine's own terminals (Broski's, on the real daemon): the list, a
 * new terminal that runs what is typed, a prompt the typing gate refuses with its draft kept and then
 * takes, the tab in dark, a close from a swipe, and the Mac's terminal apps in Settings.
 */
@OptIn(ExperimentalTestApi::class)
class TerminalsFlow(private val ui: WorkspaceUiDriver, private val machine: RealMachine) {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()

    fun run() {
        ui.tapIcon(ui.string(R.string.nav_terminals))
        ui.waitFor(hasText(BROSKI))
        Shots.save("terminals-light")

        ui.tapIcon(ui.string(R.string.terminals_new))
        ui.waitFor(ui.terminalDrawn())
        instrumentation.sendStringSync("echo broski \$((6*7))\n")
        ui.waitFor(ui.terminalShowing("broski 42"))
        Shots.save("terminals-new-terminal-light")

        promptThroughTheTypingGate()
        ui.back()
        ui.waitFor(hasText(BROSKI))
        inDark()
        closeTheNewestBySwipe()
        terminalAppsInSettings()
    }

    /**
     * Someone typing on the Mac a moment ago holds a prompt back, the draft stays and the size stays
     * with the Mac; once the gate passes it goes, and then the phone takes the size. The Mac's
     * keystroke comes from another screen on the terminal, typed just before the send, so the refusal
     * never depends on how fast the device is.
     */
    private fun promptThroughTheTypingGate() {
        val prompt = "echo sent \$((2+3))"
        Shots.shell("input keyevent KEYCODE_BACK")
        ui.waitFor(hasSetTextAction())
        ui.compose.onAllNodes(hasSetTextAction())[0].performTextInput(prompt)
        val send = hasContentDescription(ui.string(R.string.composer_send)) and hasClickAction()
        ui.awaitStill(send)
        val mac = machine.anotherScreen(MAC_COLS, MAC_ROWS)
        try {
            mac.sendInput(byteArrayOf(BACKSPACE))
            ui.touch(send)
            ui.waitFor(hasText(ui.string(R.string.terminal_refused_typing)))
            ui.waitFor(hasSetTextAction() and hasText(prompt))
            Thread.sleep(SETTLE_MS)
            ui.waitFor(hasText(ui.string(R.string.terminal_sized_by_mac, MAC_COLS, MAC_ROWS)))
            Shots.save("terminal-prompt-refused-light")
            Thread.sleep(TYPING_GATE_MS)
            ui.touch(send)
            ui.waitFor(ui.terminalShowing("sent 5"))
            ui.waitFor(hasText(ui.string(R.string.terminal_sized_by_phone)))
            ui.compose.waitUntilDoesNotExist(hasSetTextAction() and hasText(prompt), WorkspaceUiDriver.TIMEOUT_MS)
            assertEquals(0, ui.compose.onAllNodes(hasText(ui.string(R.string.terminal_refused_typing))).fetchSemanticsNodes().size)
            Shots.save("terminal-prompt-sent-light")
        } finally {
            mac.detach()
            mac.close()
        }
    }

    private fun inDark() {
        val core = (machine.context.applicationContext as BroskiApplication).core
        try {
            runBlocking { core.settingsStore.setAppearance(Appearance.Dark) }
            ui.waitFor(hasText(BROSKI))
            Shots.save("terminals-dark")
        } finally {
            runBlocking { core.settingsStore.setAppearance(Appearance.System) }
        }
    }

    /** Broski's terminals cannot be brought back, so the close asks first. */
    private fun closeTheNewestBySwipe() {
        val rows = hasContentDescription(lastComponent(machine.root), substring = true) and hasClickAction()
        ui.waitFor(rows)
        val before = ui.compose.onAllNodes(rows).fetchSemanticsNodes().size
        ui.compose.onAllNodes(rows)[before - 1].performTouchInput { swipeLeft() }
        ui.tapIcon(ui.string(R.string.terminal_close))
        ui.waitFor(hasText(ui.string(R.string.terminal_close_title)))
        Shots.save("terminals-close-light")
        ui.tapText(ui.string(R.string.terminal_close))
        ui.compose.waitUntil(WorkspaceUiDriver.TIMEOUT_MS) { ui.compose.onAllNodes(rows).fetchSemanticsNodes().size == before - 1 }
    }

    private fun terminalAppsInSettings() {
        ui.tapIcon(ui.string(R.string.nav_settings))
        val name = machine.phone.machines.value.single().name
        ui.tap(hasContentDescription(name, substring = true))
        ui.waitFor(hasText(ui.string(R.string.machines_terminals_header, name)))
        ui.waitFor(hasText(ui.string(R.string.machines_terminals_connected)))
        Shots.save("machines-terminals-light")
        ui.back()
    }

    private companion object {
        const val BROSKI = "Broski"
        const val MAC_COLS = 100
        const val MAC_ROWS = 30
        const val BACKSPACE: Byte = 0x7f

        /** Broski terminals refuse a prompt within 3 s of a keystroke (terminals.md §3). */
        const val TYPING_GATE_MS = 3_500L

        /** Long enough for a claim the refused prompt made to come back as the size. */
        const val SETTLE_MS = 1_000L
    }
}
