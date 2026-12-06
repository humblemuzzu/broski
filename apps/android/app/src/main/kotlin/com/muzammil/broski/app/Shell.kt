package com.muzammil.broski.app

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.tappableElement
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.runtime.EntryProviderScope
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import com.muzammil.broski.core.AppCore
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.core.isOnline
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.LocalTabBarClearance
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.inbox.InboxScreen
import com.muzammil.broski.feature.machines.MachinesScreen
import com.muzammil.broski.feature.pairing.PairScreen
import com.muzammil.broski.feature.screen.ScreenScreen
import com.muzammil.broski.feature.settings.AboutScreen
import com.muzammil.broski.feature.settings.AppearanceScreen
import com.muzammil.broski.feature.settings.ExperimentalSettingsScreen
import com.muzammil.broski.feature.settings.NotificationSettingsScreen
import com.muzammil.broski.feature.settings.SettingsScreen
import com.muzammil.broski.feature.settings.VoiceSettingsScreen
import com.muzammil.broski.feature.settings.terminal.KeyBarCharactersScreen
import com.muzammil.broski.feature.settings.terminal.KeyBarLayoutScreen
import com.muzammil.broski.feature.settings.terminal.KeyBarSettingsScreen
import com.muzammil.broski.feature.settings.terminal.TerminalSettingsScreen
import com.muzammil.broski.feature.settings.terminal.TerminalThemeScreen
import com.muzammil.broski.feature.terminals.TerminalsScreen
import com.muzammil.broski.feature.usage.UsageScreen
import com.muzammil.broski.feature.workspace.workspaceEntries
import uniffi.broski_core.InboxState

/**
 * The app once a Mac is paired: one [NavDisplay], which gives every screen predictive back, under the
 * floating tab bar with New Session beside it. The bar leaves with the chat, New Session, and any
 * screen the chat opens (files, git, a terminal), as iOS hides it there; while agents work, a capsule
 * above it opens the inbox narrowed to them, wherever the bar shows the inbox's list or another tab.
 */
@Composable
fun Shell(core: AppCore, phone: PhoneSession, features: Features, openRequests: OpenRequests) {
    val navigator = rememberNavigator()
    val settings by core.settings.collectAsStateWithLifecycle()
    val remoteScreen = settings?.remoteScreen == true
    OpenRequested(openRequests, phone, features, settings?.remoteScreen, navigator)
    val machines by phone.machines.collectAsStateWithLifecycle()
    val states by phone.inboxStates.collectAsStateWithLifecycle()
    val needsYou = states.count { it == InboxState.NEEDS_YOU }
    val working = states.count { it == InboxState.WORKING }
    val onlineCount = machines.count { it.health.isOnline }
    LaunchedEffect(phone, onlineCount) {
        if (onlineCount > 0) core.usage.refresh(phone)
    }
    val context = remember(phone, navigator) { FeatureContext(phone, navigator::open, navigator::back) }
    val barShown = navigator.shown.none { it.hidesTabBar }
    val workingShown = barShown && working > 0 && (navigator.tab != TopLevel.Inbox || navigator.shown.size == 1)
    val clearance = if (barShown) tabBarClearance(workingShown) else 0.dp
    val newSession = features.newSession?.let {
        {
            if (navigator.tab != TopLevel.Inbox) navigator.select(TopLevel.Inbox)
            navigator.open(NewSessionRoute)
        }
    }

    Box(Modifier.fillMaxSize()) {
        CompositionLocalProvider(LocalTabBarClearance provides clearance) {
            NavDisplay(
                backStack = navigator.entries,
                onBack = backWithHaptic(navigator),
                entryDecorators = listOf(
                    rememberSaveableStateHolderNavEntryDecorator(),
                    rememberViewModelStoreNavEntryDecorator(),
                ),
                entryProvider = entryProvider { shellEntries(core, context, features, remoteScreen, navigator) },
            )
        }
        AnimatedVisibility(
            visible = barShown,
            enter = fadeIn() + slideInVertically { it },
            exit = fadeOut() + slideOutVertically { it },
            modifier = Modifier.align(Alignment.BottomCenter),
        ) {
            FloatingTabBar(
                selected = navigator.tab,
                onSelect = navigator::select,
                needsYou = needsYou,
                working = if (workingShown) working else 0,
                onWorking = {
                    if (navigator.tab != TopLevel.Inbox) navigator.select(TopLevel.Inbox)
                    core.inboxFilters.update { it.copy(state = InboxState.WORKING) }
                },
                onNewSession = newSession,
            )
        }
    }
}

/**
 * System back, with a light tap when it is a swipe that pops a screen. The three-button bar's Back taps
 * on its own, and it is the one system navigation that takes room at the bottom.
 */
@Composable
private fun backWithHaptic(navigator: Navigator): () -> Unit {
    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current
    val buttons = WindowInsets.tappableElement
    return {
        val swiped = buttons.getBottom(density) == 0 &&
            buttons.getLeft(density, LayoutDirection.Ltr) == 0 && buttons.getRight(density, LayoutDirection.Ltr) == 0
        if (swiped && navigator.shown.size > 1) haptics.perform(Haptic.Back)
        navigator.back()
    }
}

/** The chat and what it opens draw their own bottom edge (a composer, a key row): no tab bar there. */
private val Route.hidesTabBar: Boolean
    get() = this is SessionRoute || this == NewSessionRoute || this is ScreenRoute || this is FilesRoute ||
        this is FileRoute || this is GitRoute || this is DiffRoute || this is TerminalRoute ||
        this is MuxTerminalRoute

/**
 * What a notification or a widget asked for: a session's chat once it exists and the machine is
 * still paired, else the inbox it is listed in; a Mac terminal over the inbox; the Usage tab.
 */
@Composable
private fun OpenRequested(
    openRequests: OpenRequests,
    phone: PhoneSession,
    features: Features,
    remoteScreen: Boolean?,
    navigator: Navigator,
) {
    val requested by openRequests.next.collectAsStateWithLifecycle()
    val pairLink by openRequests.pairLink.collectAsStateWithLifecycle()
    LaunchedEffect(pairLink) {
        if (pairLink != null && navigator.entries.lastOrNull() != PairRoute) navigator.open(PairRoute)
    }
    LaunchedEffect(requested, remoteScreen) {
        val route = requested ?: return@LaunchedEffect
        if (route is ScreenRoute && remoteScreen == null) return@LaunchedEffect
        when (route) {
            is SessionRoute -> {
                if (navigator.tab != TopLevel.Inbox) navigator.select(TopLevel.Inbox)
                if (features.session != null && phone.machine(route.machineId) != null) navigator.open(route)
            }
            is MuxTerminalRoute -> {
                if (navigator.tab != TopLevel.Inbox) navigator.select(TopLevel.Inbox)
                if (phone.machine(route.machineId) != null) navigator.open(route)
            }
            is ScreenRoute -> {
                if (remoteScreen == true && phone.machine(route.machineId) != null) navigator.open(route)
            }
            UsageRoute -> if (navigator.tab != TopLevel.Usage) navigator.select(TopLevel.Usage)
            else -> Unit
        }
        openRequests.taken(route)
    }
}

private fun EntryProviderScope<Route>.shellEntries(
    core: AppCore,
    context: FeatureContext,
    features: Features,
    remoteScreen: Boolean,
    navigator: Navigator,
) {
    val phone = context.phone
    val openScreen: ((String) -> Unit)? = if (remoteScreen) ({ machineId -> navigator.open(ScreenRoute(machineId)) }) else null
    entry<InboxRoute> {
        InboxScreen(
            phone = phone,
            filters = core.inboxFilters,
            onOpenSession = features.session?.let { { route -> navigator.open(route) } },
            onOpenTerminal = navigator::open,
            onNewSession = features.newSession?.let { { navigator.open(NewSessionRoute) } },
            onOpenScreen = openScreen,
        )
    }
    entry<TerminalsRoute> { TerminalsScreen(context) }
    entry<UsageRoute> { UsageScreen(core = core, phone = phone) }
    entry<MachinesRoute> {
        MachinesScreen(
            phone = phone,
            onBack = navigator::back,
            onPairAnother = { navigator.open(PairRoute) },
            onOpenScreen = openScreen,
        )
    }
    entry<ScreenRoute> { route ->
        ScreenScreen(phone = phone, machineId = route.machineId, onBack = navigator::back)
    }
    entry<PairRoute> { PairScreen(phone = phone, onBack = navigator::back, onPaired = navigator::back) }
    entry<SettingsRoute> { SettingsScreen(core = core, phone = phone, open = navigator::open) }
    entry<NotificationSettingsRoute> { NotificationSettingsScreen(core = core, onBack = navigator::back) }
    entry<AppearanceRoute> { AppearanceScreen(core = core, onBack = navigator::back) }
    entry<ExperimentalRoute> { ExperimentalSettingsScreen(core = core, onBack = navigator::back) }
    entry<TerminalSettingsRoute> { TerminalSettingsScreen(open = navigator::open, onBack = navigator::back) }
    entry<TerminalThemeRoute> { TerminalThemeScreen(onBack = navigator::back) }
    entry<KeyBarSettingsRoute> { KeyBarSettingsScreen(open = navigator::open, onBack = navigator::back) }
    entry<KeyBarLayoutRoute> { KeyBarLayoutScreen(open = navigator::open, onBack = navigator::back) }
    entry<KeyBarCharactersRoute> { KeyBarCharactersScreen(onBack = navigator::back) }
    entry<AboutRoute> { AboutScreen(phone = phone, onBack = navigator::back) }
    entry<VoiceRoute> { VoiceSettingsScreen(core = core, onBack = navigator::back) }
    features.session?.let { session -> entry<SessionRoute> { route -> context.session(route) } }
    features.newSession?.let { newSession -> entry<NewSessionRoute> { context.newSession() } }
    workspaceEntries(context)
}
