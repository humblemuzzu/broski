package com.muzammil.broski

import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import com.muzammil.broski.app.BroskiApplication
import com.muzammil.broski.core.BackendIds
import com.muzammil.broski.core.CoreState
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.core.agent
import com.muzammil.broski.feature.workspace.Answer
import com.muzammil.broski.feature.workspace.terminal.answered
import com.muzammil.broski.feature.workspace.terminal.onTerminals
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assume.assumeTrue
import uniffi.broski_contract.ClientMessage
import uniffi.broski_contract.NewSessionOptions
import uniffi.broski_contract.NewSessionResult
import uniffi.broski_contract.PromptInput
import uniffi.broski_contract.PromptMode
import uniffi.broski_contract.PromptRequest
import uniffi.broski_contract.ServerMessage
import uniffi.broski_contract.SessionCreateRequest
import uniffi.broski_contract.SessionRef
import uniffi.broski_core.MuxTerminalUpdate
import uniffi.broski_core.MuxTerminalView
import uniffi.broski_core.SessionUpdate
import uniffi.broski_core.SessionView
import uniffi.broski_mux_proto.MuxAttachMode

/**
 * The machine scripts/test-android-real-machine.sh started: its offer, the folder its bridge serves
 * (a git repository with a change and an untracked file), and the channel to its stdin commands.
 */
class RealMachine private constructor(val offer: String, val root: String, private val control: String) {
    val context: Context = InstrumentationRegistry.getInstrumentation().targetContext

    val phone: PhoneSession
        get() = ((context.applicationContext as BroskiApplication).core.state.value as CoreState.Ready).session

    /** The one machine the first test paired. */
    val machineId: String
        get() = requireNotNull(phone.machines.value.singleOrNull()) { "the machine is paired by the first test" }.id

    /** The name the machine's bridge gives the agent its sessions run on: its fake backend, served as `pi`. */
    val agentName: String
        get() = phone.machines.value.agent(machineId, BackendIds.PI).name

    /**
     * A session with one finished exchange in the served folder (test-machine's `seed`); [external], one
     * another client made (a terminal), which this phone may only watch.
     */
    fun seed(title: String, external: Boolean = false): SessionRef {
        val answer = command(buildJsonObject {
            put("seed", title)
            if (external) put("external", true)
        })
        return session(requireNotNull(answer["seeded"]?.jsonObject) { "seeded: $answer" })
    }

    /** The session's next run streams, then holds until released or stopped (test-machine's `script`). */
    fun scriptHold(session: SessionRef) = script(session, "hold")

    /** The session's next run plays [scenario] (`packages/bridge/scripts/dev-fake-bridge/scenarios.ts`). */
    fun script(session: SessionRef, scenario: String) {
        val answer = command(buildJsonObject {
            put("script", wire(session))
            put("scenario", scenario)
        })
        check(answer["scripted"] != null) { "scripted: $answer" }
    }

    /** Ends the hold the session's run waits in (test-machine's `release`). */
    fun release(session: SessionRef) {
        val answer = command(buildJsonObject { put("release", wire(session)) })
        check(answer["released"] != null) { "released: $answer" }
    }

    /** The machine's next [method] call (`open` for an attach or a new session, or `prompt`) is refused as an agent whose sign-in ended (test-machine's `refuse`). */
    fun refuseAsSignedOut(method: String) {
        val answer = command(buildJsonObject {
            put("refuse", method)
            put("refusal", "signin")
        })
        check(answer["refused"] != null) { "refused: $answer" }
    }

    /** A terminal runs the session through the scenario "permission": it waits on a permission to run bash, which no phone prompted (test-machine's `run`). */
    fun runAsTerminalWithPermission(session: SessionRef) {
        val answer = command(buildJsonObject {
            put("run", wire(session))
            put("scenario", "permission")
        })
        check(answer["running"] != null) { "running: $answer" }
    }

    /**
     * From now on the bridge recognises [group], the process group in front of a terminal, as running
     * [session], so the daemon links that terminal to the session (test-machine's `locate`).
     */
    fun linkTerminal(group: UInt, session: SessionRef) {
        val answer = command(buildJsonObject {
            put("locate", group.toLong())
            put("session", wire(session))
        })
        check(answer["located"] != null) { "located: $answer" }
    }

    /** A new Broski terminal in the served folder through the app's core, and its process group in front once the Mac tells it. */
    fun newTerminal(): Pair<String, UInt> = runBlocking {
        val link = requireNotNull(phone.machine(machineId))
        val terminal = (link.onTerminals { it.create(null, root, null) } as Answer.Done).value
        val workspace = link.watchTerminals()
        try {
            withTimeout(FOREGROUND_TIMEOUT_MS) {
                var group: UInt? = null
                while (group == null) {
                    val snapshot = requireNotNull(workspace.nextChange()) { "the machine's terminals ended" }
                    group = snapshot.terminals.firstOrNull { it.id == terminal }?.foreground?.pid
                }
                terminal to group
            }
        } finally {
            workspace.stop()
            workspace.close()
        }
    }

    fun closeTerminal(terminal: String) = runBlocking {
        requireNotNull(phone.machine(machineId)).onTerminals { it.close(terminal, 0u) }
    }

    /** A new Pi session in the served folder, through the app's own `Machine`. */
    suspend fun newSession(): SessionRef {
        val machine = requireNotNull(phone.machine(machineId))
        val options = NewSessionOptions(cwd = root, modelId = null, thinking = null, modes = null)
        val created = machine.request(ClientMessage.SessionCreate(SessionCreateRequest("", BackendIds.PI, options))) as ServerMessage.SessionCreateResult
        return (created.v1.result as NewSessionResult.Accepted).v1.session
    }

    /** Prompts `session` through the app's own `Machine`, with a view on it as the bridge takes a prompt only for a viewed session. */
    suspend fun prompt(session: SessionRef, text: String): SessionView {
        val machine = requireNotNull(phone.machine(machineId))
        val view = machine.attach(session)
        check(view.nextUpdate() is SessionUpdate.Reset) { "the view starts from a snapshot" }
        val input = PromptInput(UUID.randomUUID().toString(), PromptMode.START, text, emptyList(), null)
        machine.request(ClientMessage.Prompt(PromptRequest("", session, input)))
        return view
    }

    /**
     * Another screen on the newest terminal, as the Mac's own window would be: a view through the
     * app's core that takes the size at [cols] by [rows] and may type. Detach it when done.
     */
    fun anotherScreen(cols: Int, rows: Int): MuxTerminalView = runBlocking {
        val link = requireNotNull(phone.machine(machineId))
        val newest = (link.onTerminals { it.answered() } as Answer.Done).value!!.terminals.last()
        link.attachTerminal(newest.id, MuxAttachMode.ACTIVE, cols.toUShort(), rows.toUShort(), CELL_W, CELL_H).also { view ->
            while (view.nextUpdate() !is MuxTerminalUpdate.SizeControl) Unit
            view.resize(cols.toUShort(), rows.toUShort(), CELL_W, CELL_H)
            view.claim(true)
        }
    }

    private fun command(body: JsonObject): JsonObject {
        val connection = URL(control).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toString().toByteArray()) }
            return Json.parseToJsonElement(connection.inputStream.use { it.readBytes().decodeToString() }).jsonObject
        } finally {
            connection.disconnect()
        }
    }

    private fun wire(session: SessionRef) = buildJsonObject {
        put("backend", session.backend)
        put("sessionId", session.sessionId)
    }

    private fun session(json: JsonObject): SessionRef {
        return SessionRef(json.getValue("backend").jsonPrimitive.content, json.getValue("sessionId").jsonPrimitive.content)
    }

    companion object {
        private const val CELL_W: UShort = 9u
        private const val CELL_H: UShort = 18u

        /** A Broski terminal reads its foreground at most every 2 s with nothing printed. */
        private const val FOREGROUND_TIMEOUT_MS = 20_000L

        /** The machine the instrumentation arguments name; the test is skipped without them. */
        fun fromArguments(): RealMachine {
            val arguments = InstrumentationRegistry.getArguments()
            val offer = arguments.getString("offer")
            val root = arguments.getString("root")
            val control = arguments.getString("control")
            assumeTrue("needs -e offer, -e root and -e control from scripts/test-android-real-machine.sh", offer != null && root != null && control != null)
            return RealMachine(offer!!, root!!, control!!)
        }
    }
}
