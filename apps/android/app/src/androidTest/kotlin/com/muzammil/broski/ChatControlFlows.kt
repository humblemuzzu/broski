package com.muzammil.broski

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.lifecycle.Lifecycle
import com.muzammil.broski.app.BroskiApplication
import com.muzammil.broski.core.settings.Appearance
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue

/**
 * The chat's controls for what an agent does on its own on the real machine: one background task
 * stopped while the run goes on, and an agent whose sign-in ended refusing an attach, a prompt and a
 * new session, each card in its words with a link that opens the browser.
 */
@OptIn(ExperimentalTestApi::class)
class ChatControlFlows(private val ui: WorkspaceUiDriver, private val machine: RealMachine, private val chat: ChatFlows) {
    private val compose get() = ui.compose

    /** The background run leaves a job and a subagent: the open bar stops the job alone; Stop ends the run and spares the subagent, stopped last. */
    fun stopOneBackgroundTask() {
        chat.open("Watch the daemon", "background")
        chat.send("Tail the daemon log and review the pairing code")
        chat.touchText(compose.activity.resources.getQuantityString(R.plurals.chat_background_tasks, 2, 2))
        val stopJob = hasContentDescription(ui.string(R.string.chat_stop_task, "tail the daemon log")) and hasClickAction()
        val stopReview = hasContentDescription(ui.string(R.string.chat_stop_task, "Review the pairing code")) and hasClickAction()
        ui.waitFor(stopReview)
        chat.shot("chat-background-stoppable-light")
        chat.touch(stopJob)
        compose.waitUntil(TIMEOUT_MS) { compose.onAllNodes(stopJob).fetchSemanticsNodes().isEmpty() }
        compose.onAllNodes(hasText("tail -F /tmp/broski-daemon.log")).assertCountEquals(0)
        compose.onAllNodes(stopReview).assertCountEquals(1)
        compose.onAllNodes(hasContentDescription(ui.string(R.string.composer_stop))).assertCountEquals(1)
        chat.shot("chat-background-task-stopped-light")
        chat.touch(hasContentDescription(ui.string(R.string.composer_stop)) and hasClickAction())
        chat.waitForTheRunToEnd()
        compose.onAllNodes(stopReview).assertCountEquals(1)
        chat.shot("chat-background-run-stopped-light")
        chat.touch(stopReview)
        val title = hasText(ui.string(R.string.chat_background_title))
        compose.waitUntil(TIMEOUT_MS) { compose.onAllNodes(title).fetchSemanticsNodes().isEmpty() }
        ui.back()
    }

    /** A sign-in refusal of an attach, a prompt and a new session: each card says the agent's words with their link, which opens the browser. */
    fun signInRefusals() {
        val core = (machine.context.applicationContext as BroskiApplication).core
        try {
            runBlocking { core.settingsStore.setAppearance(Appearance.Light) }
            refusedInTheChat()
            startRefused("light")
            runBlocking { core.settingsStore.setAppearance(Appearance.Dark) }
            startRefused("dark")
        } finally {
            runBlocking { core.settingsStore.setAppearance(Appearance.System) }
        }
    }

    /** The chat's attach refused (its view-end card, whose link a touch opens, then Try again), then its prompt (a notice). */
    private fun refusedInTheChat() {
        val words = hasText(SIGNED_OUT, substring = true)
        machine.refuseAsSignedOut("open")
        chat.open("Sign in again")
        ui.waitFor(hasText(ui.string(R.string.chat_view_refused)))
        ui.waitFor(words)
        chat.shot("chat-refused-signin-light")
        touchLink("signin-link-opened")
        chat.touchText(ui.string(R.string.chat_view_retry))
        compose.waitUntil(TIMEOUT_MS) { compose.onAllNodes(words).fetchSemanticsNodes().isEmpty() }
        machine.refuseAsSignedOut("prompt")
        chat.send("Pick up where we left off")
        ui.waitFor(words)
        expectLink()
        chat.shot("chat-signin-notice-light")
        ui.back()
    }

    /** New session's Send, refused: the card above the composer says the agent's words. */
    private fun startRefused(suffix: String) {
        chat.touch(hasContentDescription(ui.string(R.string.new_session)) and hasClickAction())
        ui.waitFor(hasText(ui.string(R.string.new_session_question)))
        machine.refuseAsSignedOut("open")
        compose.onAllNodes(hasSetTextAction())[0].performTextInput("Start the changelog")
        chat.touch(hasContentDescription(ui.string(R.string.composer_send)) and hasClickAction())
        ui.waitFor(hasText(SIGNED_OUT, substring = true))
        expectLink()
        chat.shot("new-session-signin-$suffix")
        ui.back()
    }

    /** The refusal's URL is a link in its text, which a touch opens (`touchLink`). */
    private fun expectLink() {
        val text = compose.onAllNodes(hasText(LINK, substring = true))[0].fetchSemanticsNode().config[SemanticsProperties.Text].first()
        assertTrue("the URL is a link", text.getLinkAnnotations(0, text.length).isNotEmpty())
    }

    /** A finger on the middle of the refusal's link: the browser comes over the app, and back returns to it. */
    private fun touchLink(shotName: String) {
        val node = compose.onAllNodes(hasText(LINK, substring = true))[0]
        val layouts = mutableListOf<TextLayoutResult>()
        node.fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts)
        val layout = layouts.single()
        val box = layout.getBoundingBox(layout.layoutInput.text.indexOf(LINK) + LINK.length / 2)
        node.performTouchInput { click(box.center) }
        val scenario = compose.activityRule.scenario
        compose.waitUntil(TIMEOUT_MS) { scenario.state != Lifecycle.State.RESUMED }
        Thread.sleep(BROWSER_SETTLE_MS)
        Shots.save(shotName)
        Shots.shell("input keyevent KEYCODE_BACK")
        compose.waitUntil(TIMEOUT_MS) { scenario.state == Lifecycle.State.RESUMED }
    }

    private companion object {
        const val TIMEOUT_MS = 20_000L
        const val BROWSER_SETTLE_MS = 2_000L
        const val SIGNED_OUT = "Your sign-in has ended."
        const val LINK = "https://example.com/terms"
    }
}
