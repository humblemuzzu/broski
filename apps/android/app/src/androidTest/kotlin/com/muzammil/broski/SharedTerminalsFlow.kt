package com.muzammil.broski

import android.app.Activity
import android.app.Instrumentation
import android.content.ClipboardManager
import android.content.Intent
import android.content.IntentFilter
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.core.content.FileProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.muzammil.broski.app.BroskiApplication
import com.muzammil.broski.core.settings.Appearance
import java.io.File
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import uniffi.broski_contract.SessionRef

/**
 * A conversation and the Mac terminal that runs it, against the real daemon and bridge: once the bridge
 * recognises the terminal's process group as a session another client made (so watched only here), the
 * inbox row offers Open Live Terminal; the terminal takes a file picked from the prompt bar's `+` and
 * puts its path in the draft; a copy a program makes there is offered and lands on the phone's clipboard
 * only on Copy Here; Reader opens the chat, whose message goes to the terminal's prompt bar because a
 * Broski terminal cannot say whether its program is idle, and stays the chat's draft until the terminal
 * sends it. A conversation this phone drives keeps its own composer though a terminal runs it, with Open
 * Live Terminal in its overflow. Last, Continue in a Terminal on a backend that cannot is refused in words.
 */
@OptIn(ExperimentalTestApi::class)
class SharedTerminalsFlow(private val ui: WorkspaceUiDriver, private val machine: RealMachine) {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val token = UUID.randomUUID().toString().take(8)

    fun run() {
        val title = "Run in a terminal $token"
        val session = machine.seed(title, external = true)
        val (terminal, group) = machine.newTerminal()
        try {
            machine.linkTerminal(group, session)
            openTheLiveTerminalFromItsRow(title, session, terminal)
            aPickedFilesPathLandsInTheDraft()
            aMacCopyIsOfferedAndTakenOnTap()
            readerOpensTheChatWhoseMessageWaitsInTheTerminal()
        } finally {
            machine.closeTerminal(terminal)
        }
        aChatThisPhoneDrivesKeepsItsComposer()
        continueInATerminalIsRefusedInWords()
    }

    private fun openTheLiveTerminalFromItsRow(title: String, session: SessionRef, terminal: String) {
        ui.tapIcon(ui.string(R.string.nav_inbox))
        ui.compose.waitUntil(LINK_TIMEOUT_MS) {
            machine.phone.inboxRows.value.any { it.session == session && it.liveTerminal == terminal }
        }
        val row = hasContentDescription(title, substring = true) and hasContentDescription(ui.string(R.string.live_terminal_place), substring = true)
        ui.waitFor(row)
        ui.compose.onAllNodes(row)[0].performTouchInput { longClick() }
        ui.waitFor(hasText(ui.string(R.string.session_open_live_terminal)))
        Shots.save("inbox-open-live-terminal")
        ui.tapText(ui.string(R.string.session_open_live_terminal))
        ui.waitFor(hasContentDescription(ui.string(R.string.terminal_reader)) and hasClickAction())
        ui.waitFor(ui.terminalDrawn())
        Shots.save("terminal-linked-light")
    }

    /** The documents picker answers with a file of the app's own, as a person picking it would. */
    private fun aPickedFilesPathLandsInTheDraft() {
        val file = File(machine.context.cacheDir, "shared/notes-$token.txt").apply {
            parentFile?.mkdirs()
            writeText("uploaded $token\n")
        }
        val uri = FileProvider.getUriForFile(machine.context, "${machine.context.packageName}.files", file)
        val picker = IntentFilter(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            addDataType("*/*")
        }
        val monitor = instrumentation.addMonitor(picker, Instrumentation.ActivityResult(Activity.RESULT_OK, Intent().setData(uri)), true)
        try {
            ui.waitFor(hasSetTextAction())
            ui.compose.onAllNodes(hasSetTextAction())[0].performTextInput("cat ")
            ui.tapIcon(ui.string(R.string.terminal_send_to_mac_menu))
            ui.tapText(ui.string(R.string.terminal_upload_file))
            val draft = hasSetTextAction() and hasText("cat /", substring = true) and hasText("notes-$token.txt ", substring = true)
            ui.waitFor(draft)
            assertEquals(1, monitor.hits)
            Shots.save("terminal-upload-path-in-draft")
            send()
            ui.waitFor(ui.terminalShowing("uploaded $token"))
        } finally {
            instrumentation.removeMonitor(monitor)
            file.delete()
        }
    }

    private fun aMacCopyIsOfferedAndTakenOnTap() {
        val copied = "copied $token"
        val encoded = Base64.getEncoder().encodeToString(copied.toByteArray())
        ui.compose.onAllNodes(hasSetTextAction())[0].performTextInput("printf '\\033]52;c;$encoded\\007'")
        send()
        ui.waitFor(hasText(ui.string(R.string.terminal_copied_on_mac)))
        assertEquals("nothing reaches the phone's clipboard before the tap", false, clipboardText() == copied)
        Shots.save("terminal-mac-copy-offer")
        ui.tapText(ui.string(R.string.terminal_copy_here))
        ui.compose.waitUntil(WorkspaceUiDriver.TIMEOUT_MS) { clipboardText() == copied }
        // The system's clipboard preview stays over the next screenshots until a real touch lands outside it.
        Shots.shell("input tap 1 1")
        ui.compose.waitUntilDoesNotExist(hasText(ui.string(R.string.terminal_copied_on_mac)), WorkspaceUiDriver.TIMEOUT_MS)
    }

    /**
     * The message the terminal would not take waits in its prompt bar and stays in the chat: left unsent,
     * it is the chat's draft again; sent from the terminal, it leaves the chat too.
     */
    private fun readerOpensTheChatWhoseMessageWaitsInTheTerminal() {
        ui.tapIcon(ui.string(R.string.terminal_reader))
        ui.waitFor(hasText(ui.string(R.string.live_terminal_place)))
        Shots.save("chat-live-terminal-light")
        inDark("chat-live-terminal-dark")
        val message = "echo chat \$((6*7+1))"
        ui.compose.onAllNodes(hasSetTextAction())[0].performTextInput(message)
        send()
        waitInTheTerminal(message)
        ui.back()
        ui.waitFor(hasText(ui.string(R.string.live_terminal_place)))
        ui.waitFor(hasSetTextAction() and hasText(message))
        Shots.save("chat-keeps-the-waiting-message")
        send()
        waitInTheTerminal(message)
        Shots.save("terminal-message-from-chat")
        send()
        ui.waitFor(ui.terminalShowing("chat 43"))
        ui.compose.waitUntilDoesNotExist(hasText(ui.string(R.string.terminal_waiting_no_idle_check)), WorkspaceUiDriver.TIMEOUT_MS)
        ui.back()
        ui.waitFor(hasText(ui.string(R.string.live_terminal_place)))
        ui.compose.waitUntilDoesNotExist(hasSetTextAction() and hasText(message), WorkspaceUiDriver.TIMEOUT_MS)
    }

    private fun waitInTheTerminal(message: String) {
        ui.waitFor(hasContentDescription(ui.string(R.string.terminal_reader)))
        ui.waitFor(hasSetTextAction() and hasText(message))
        ui.waitFor(hasText(ui.string(R.string.terminal_waiting_no_idle_check)))
    }

    /** A chat the phone drives, linked to a terminal, sends through the bridge as ever: its composer, model pill and all. */
    private fun aChatThisPhoneDrivesKeepsItsComposer() {
        val title = "Driven from here $token"
        val session = machine.seed(title)
        val (terminal, group) = machine.newTerminal()
        try {
            machine.linkTerminal(group, session)
            ui.compose.waitUntil(LINK_TIMEOUT_MS) {
                machine.phone.inboxRows.value.any { it.session == session && it.liveTerminal == terminal }
            }
            backToTheInbox()
            ui.tap(hasContentDescription(title, substring = true) and hasClickAction())
            ui.touch(hasSetTextAction())
            ui.waitFor(hasContentDescription(ui.string(R.string.composer_model_pill, ""), substring = true) and hasClickAction())
            assertEquals(0, ui.compose.onAllNodes(hasText(ui.string(R.string.live_terminal_place))).fetchSemanticsNodes().size)
            Shots.save("chat-driven-linked-keeps-composer")
            ui.tapIcon(ui.string(R.string.chat_more))
            ui.tapText(ui.string(R.string.session_open_live_terminal))
            ui.waitFor(hasContentDescription(ui.string(R.string.terminal_reader)) and hasClickAction())
            ui.waitFor(ui.terminalDrawn())
        } finally {
            machine.closeTerminal(terminal)
        }
    }

    private fun backToTheInbox() {
        val inbox = hasContentDescription(ui.string(R.string.nav_inbox)) and hasClickAction()
        repeat(SCREENS_DEEP) { if (ui.compose.onAllNodes(inbox).fetchSemanticsNodes().isEmpty()) ui.back() }
        ui.tap(inbox)
    }

    private fun continueInATerminalIsRefusedInWords() {
        backToTheInbox()
        val title = "Stays here $token"
        machine.seed(title)
        ui.tap(hasContentDescription(title, substring = true) and hasClickAction())
        ui.tapIcon(ui.string(R.string.chat_more))
        ui.tapText(ui.string(R.string.chat_menu_continue_in_terminal))
        ui.waitFor(hasText(ui.string(R.string.chat_handoff_unsupported)))
        Shots.save("chat-handoff-refused")
    }

    private fun inDark(shot: String) {
        val core = (machine.context.applicationContext as BroskiApplication).core
        try {
            runBlocking { core.settingsStore.setAppearance(Appearance.Dark) }
            ui.compose.waitUntil(WorkspaceUiDriver.TIMEOUT_MS) { core.settings.value?.appearance == Appearance.Dark }
            ui.compose.waitForIdle()
            Shots.save(shot)
        } finally {
            runBlocking { core.settingsStore.setAppearance(Appearance.System) }
        }
    }

    private fun send() {
        val send = hasContentDescription(ui.string(R.string.composer_send)) and hasClickAction()
        ui.touch(send)
    }

    private fun clipboardText(): String? {
        var text: String? = null
        instrumentation.runOnMainSync {
            val clip = machine.context.getSystemService(ClipboardManager::class.java).primaryClip
            text = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()
        }
        return text
    }

    private companion object {
        /** The daemon asks about every terminal with a process in front at least every 10 s. */
        const val LINK_TIMEOUT_MS = 30_000L

        /** The most screens a step leaves over the inbox: a terminal, the chat Reader opened and the terminal holding its message. */
        const val SCREENS_DEEP = 3
    }
}
