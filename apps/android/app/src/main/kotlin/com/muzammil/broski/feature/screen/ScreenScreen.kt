package com.muzammil.broski.feature.screen

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.R
import com.muzammil.broski.core.PhoneSession
import com.muzammil.broski.design.DarkStage
import com.muzammil.broski.feature.promptbar.PromptBar
import com.muzammil.broski.feature.promptbar.rememberPromptState
import com.muzammil.broski.design.EmptyState
import com.muzammil.broski.design.PrimaryButton
import com.muzammil.broski.feature.workspace.PathTopBar
import com.muzammil.broski.feature.workspace.terminal.rememberTerminalPreferences
import uniffi.broski_core.AuthScheme

/**
 * A Mac's screen over Broski Link: its picture edge to edge on black, the pointer and keys on a
 * control bar under it that rides on the keyboard while the person types into the Mac.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ScreenScreen(
    phone: PhoneSession,
    machineId: String,
    onBack: () -> Unit,
) {
    val preferences by rememberScreenPreferences()
    val viewModel = viewModel(key = "screen:$machineId") {
        ScreenViewModel(phone, machineId, preferences.pointerMode, if (ScreenDemo.isOn) ScreenDemo.desktop() else null)
    }
    val state by viewModel.state.collectAsStateWithLifecycle()
    val machines by phone.machines.collectAsStateWithLifecycle()
    val machineName = machines.firstOrNull { it.id == machineId }?.name
        ?: stringResource(R.string.screen_default_title)
    val context = LocalContext.current
    val terminal by rememberTerminalPreferences()
    var typingPassword by remember { mutableStateOf(false) }
    val typing = remember { LiveTyping() }
    val prompt = rememberPromptState()
    var writing by remember { mutableStateOf(false) }
    val imeVisible = WindowInsets.isImeVisible
    val typingLive = imeVisible && !writing
    val keyboardController = LocalSoftwareKeyboardController.current

    SyncMacClipboard(context, state.clipboardFromMac)
    LaunchedEffect(state.pointerMode) { preferences.store.setPointerMode(state.pointerMode) }

    DarkStage(state.phase.showsCanvas) {
        Scaffold(
            containerColor = if (state.phase.showsCanvas) Color.Black else MaterialTheme.colorScheme.surface,
            topBar = {
                PathTopBar(
                    title = state.desktopName.ifBlank { machineName },
                    path = subtitle(state),
                    onBack = onBack,
                    containerColor = Color.Transparent,
                    mono = false,
                )
            },
        ) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding()) {
                ScreenBody(
                    state = state,
                    machineName = machineName,
                    viewModel = viewModel,
                    naturalScrolling = preferences.naturalScrolling,
                    modifier = Modifier.weight(1f),
                )
                if (state.phase == ScreenPhase.Live && !writing) {
                    ScreenControlBar(
                        state = state,
                        viewModel = viewModel,
                        feel = terminal.feel,
                        keyboardShown = imeVisible,
                        actions = ScreenBarActions(
                            typePassword = { typingPassword = true },
                            paste = { readPhoneClipboard(context)?.let(viewModel::pasteClipboard) },
                            toggleKeyboard = { if (imeVisible) keyboardController?.hide() else typing.show() },
                        ),
                        modifier = Modifier
                            .screenInput(
                                ScreenTyping(viewModel::typeLive, { viewModel.tapKey(BACKSPACE) }, { viewModel.tapKey(RETURN) }),
                                typing.requests,
                            )
                            .focusRequester(typing.focus)
                            .focusable(),
                    )
                }
                if (state.phase == ScreenPhase.Live && !typingLive) {
                    PromptBar(
                        id = "screen:$machineId",
                        state = prompt,
                        enabled = true,
                        folder = null,
                        onSend = {
                            viewModel.typeText(it, false)
                            true
                        },
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 4.dp).onFocusChanged { writing = it.hasFocus },
                    )
                }
            }
        }
    }

    ScreenDialogs(
        phase = state.phase,
        machineName = machineName,
        initialUsername = state.savedUsername,
        typingPassword = typingPassword,
        onSubmitAuth = viewModel::submitCredentials,
        onCancelAuth = onBack,
        onSendPassword = { text, submit ->
            typingPassword = false
            viewModel.typeText(text, submit)
        },
        onDismissPassword = { typingPassword = false },
    )
}

@Composable
private fun SyncMacClipboard(context: Context, text: String?) {
    LaunchedEffect(text) {
        val value = text ?: return@LaunchedEffect
        val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        manager?.setPrimaryClip(ClipData.newPlainText("Mac clipboard", value))
    }
}

private fun readPhoneClipboard(context: Context): String? {
    val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
    return manager?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.takeIf { it.isNotEmpty() }
}

private const val BACKSPACE = 0xff08U
private const val RETURN = 0xff0dU

/** The live keyboard's focus, and its requests to open, which the bar's keyboard key makes. */
@Stable
private class LiveTyping {
    val focus = FocusRequester()
    var requests by mutableIntStateOf(0)
        private set

    fun show() {
        focus.requestFocus()
        requests++
    }
}

private val ScreenPhase.showsCanvas: Boolean
    get() = this !is ScreenPhase.Disabled && this !is ScreenPhase.Closed

/** The screen's size and how the pointer moves, once it shows. */
@Composable
private fun subtitle(state: ScreenUiState): String? {
    if (state.phase != ScreenPhase.Live || state.frameWidth <= 0) return null
    val mode = stringResource(if (state.pointerMode == PointerMode.Trackpad) R.string.screen_mode_trackpad else R.string.screen_mode_touch)
    return stringResource(R.string.screen_subtitle, state.frameWidth, state.frameHeight, mode)
}

@Composable
private fun ScreenBody(
    state: ScreenUiState,
    machineName: String,
    viewModel: ScreenViewModel,
    naturalScrolling: Boolean,
    modifier: Modifier,
) {
    Box(modifier.fillMaxSize()) {
        when (val phase = state.phase) {
            is ScreenPhase.Disabled -> EmptyState(
                title = stringResource(R.string.screen_disabled_title),
                body = stringResource(R.string.screen_disabled_body, machineName, phase.detail),
                action = { PrimaryButton(stringResource(R.string.screen_try_again), viewModel::connectSaved) },
            )
            is ScreenPhase.Closed -> EmptyState(
                title = stringResource(R.string.screen_disconnected_title),
                body = phase.detail,
                action = { PrimaryButton(stringResource(R.string.screen_reconnect), viewModel::connectSaved) },
            )
            else -> ScreenCanvas(
                state = state,
                pointer = ScreenPointer(viewModel::moveCursorBy, viewModel::click, viewModel::scroll),
                naturalScrolling = naturalScrolling,
            )
        }
    }
}

@Composable
private fun ScreenDialogs(
    phase: ScreenPhase,
    machineName: String,
    initialUsername: String,
    typingPassword: Boolean,
    onSubmitAuth: (String, String, Boolean) -> Unit,
    onCancelAuth: () -> Unit,
    onSendPassword: (String, Boolean) -> Unit,
    onDismissPassword: () -> Unit,
) {
    if (phase is ScreenPhase.AuthRequired) {
        ScreenAuthDialog(
            machineName = machineName,
            initialUsername = initialUsername,
            needsUsername = AuthScheme.APPLE_CREDENTIALS in phase.schemes,
            errorMessage = phase.errorMessage,
            onSubmit = onSubmitAuth,
            onDismiss = onCancelAuth,
        )
    }
    if (typingPassword) ScreenPasswordDialog(onSend = onSendPassword, onDismiss = onDismissPassword)
}

@Composable
private fun ScreenAuthDialog(
    machineName: String,
    initialUsername: String,
    needsUsername: Boolean,
    errorMessage: String?,
    onSubmit: (String, String, Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    var username by remember(initialUsername) { mutableStateOf(initialUsername) }
    var password by remember { mutableStateOf("") }
    var rememberLogin by remember { mutableStateOf(true) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.screen_auth_title, machineName)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (errorMessage != null) {
                    Text(
                        errorMessage,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                if (needsUsername) {
                    OutlinedTextField(
                        value = username,
                        onValueChange = { username = it },
                        label = { Text(stringResource(R.string.screen_auth_username)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text(stringResource(R.string.screen_auth_password)) },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = rememberLogin, onCheckedChange = { rememberLogin = it })
                    Text(stringResource(R.string.screen_auth_remember))
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val u = username.trim()
                    val p = password
                    password = ""
                    onSubmit(u, p, rememberLogin)
                },
                enabled = password.isNotEmpty() && (!needsUsername || username.isNotBlank()),
            ) { Text(stringResource(R.string.screen_auth_connect)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}

@Composable
private fun ScreenPasswordDialog(
    onSend: (String, Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    var text by remember { mutableStateOf("") }
    var pressReturn by remember { mutableStateOf(true) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.screen_type_password_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    label = { Text(stringResource(R.string.screen_auth_password)) },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = pressReturn, onCheckedChange = { pressReturn = it })
                    Text(stringResource(R.string.screen_press_return))
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val value = text
                    text = ""
                    onSend(value, pressReturn)
                },
                enabled = text.isNotEmpty(),
            ) { Text(stringResource(R.string.screen_action_send)) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.action_cancel)) }
        },
    )
}
