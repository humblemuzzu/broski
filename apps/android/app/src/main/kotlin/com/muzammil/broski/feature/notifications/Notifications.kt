package com.muzammil.broski.feature.notifications

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ProcessLifecycleOwner
import com.muzammil.broski.core.AppCore
import com.muzammil.broski.core.CoreState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

/**
 * The app's notifications for the life of the process, made by the Application: the channels, the
 * FCM token and its registration with every machine, what the person wants pushed (told to every
 * machine), and the Live Update while agents work. Each phone session the core starts (a first
 * start, a Start Over) gets its own registration and Live Update.
 */
class Notifications(private val context: Context, private val core: AppCore) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** This install's FCM token, once Firebase gives one; PushService replaces it when FCM rotates it. */
    val pushToken = MutableStateFlow<String?>(null)

    fun start() {
        scope.launch {
            val notifier = kotlinx.coroutines.withContext(Dispatchers.IO) { Notifier(context) }
            val pushEnabled = kotlinx.coroutines.withContext(Dispatchers.IO) { FirebasePush.start(context) }
            if (pushEnabled) launch { FirebasePush.token()?.let { pushToken.value = it } }
            launch { currentSession.filterNotNull().collect(notifier::cancelSession) }
            launch { currentTerminal.filterNotNull().collect(notifier::cancelTerminal) }
            core.state.collectLatest { state ->
                val phone = (state as? CoreState.Ready)?.session ?: return@collectLatest
                val liveUpdates = core.settings.filterNotNull().map { it.liveUpdates }.distinctUntilChanged()
                coroutineScope {
                    launch { PushRegistration(phone, pushToken).run() }
                    launch { NotifySync(phone, core.settings).run() }
                    launch { AnsweredAlerts(phone, notifier).run() }
                    launch { LiveUpdate(context, phone, liveUpdates, core::holdConnected).run() }
                }
            }
        }
    }

    companion object {
        /** The chat on screen: its session's notifications come down and new ones stay quiet. */
        internal val currentSession = MutableStateFlow<SessionTarget?>(null)

        /** The Mac terminal on screen: the same for its agent's, whether or not they name a conversation. */
        internal val currentTerminal = MutableStateFlow<TerminalTarget?>(null)

        /** What is on screen while the app is in the foreground; nothing while it is not. */
        fun visibleInForeground(): OnScreen =
            if (ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
                OnScreen(currentSession.value, currentTerminal.value)
            } else {
                OnScreen(null, null)
            }
    }
}

/** While on screen, [target]'s notifications come down and new ones stay quiet. */
@Composable
fun VisibleSession(target: SessionTarget) = OnScreenWhileShown(Notifications.currentSession, target)

/** While a Mac terminal's screen shows, the notifications its agent raised come down and new ones stay quiet. */
@Composable
fun VisibleTerminal(target: TerminalTarget) = OnScreenWhileShown(Notifications.currentTerminal, target)

@Composable
private fun <T : Any> OnScreenWhileShown(current: MutableStateFlow<T?>, target: T) {
    DisposableEffect(target) {
        current.value = target
        onDispose { current.compareAndSet(target, null) }
    }
}
