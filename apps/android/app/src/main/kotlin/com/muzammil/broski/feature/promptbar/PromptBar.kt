package com.muzammil.broski.feature.promptbar

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import com.muzammil.broski.R
import com.muzammil.broski.core.voice.DictationTarget
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.perform
import com.muzammil.broski.feature.chat.composer.Composer
import com.muzammil.broski.feature.chat.composer.ComposerActions
import com.muzammil.broski.feature.chat.composer.ComposerLook
import com.muzammil.broski.feature.chat.composer.ComposerSettings
import com.muzammil.broski.feature.chat.composer.ComposerState
import com.muzammil.broski.feature.chat.composer.SettingActions
import com.muzammil.broski.feature.chat.composer.dictation.DictationHook
import com.muzammil.broski.feature.chat.composer.dictation.LocalDictation
import com.muzammil.broski.feature.chat.composer.sendButton
import uniffi.broski_contract.PromptMode
import uniffi.broski_core.DictationSources
import uniffi.broski_core.Machine

/** The folder whose names dictation gives the model: its entries and git's changed files. */
class PromptFolder(val machine: Machine, val machineId: String, val cwd: String)

/**
 * What is written in a prompt bar, kept by its screen so it outlives the bar while the key bar takes its
 * place, and saved with the screen's state so it outlives the activity too.
 */
@Composable
fun rememberPromptState(draft: String = ""): ComposerState {
    val scope = rememberCoroutineScope()
    val saver = Saver<ComposerState, String>(save = { it.input.text.toString() }, restore = { ComposerState(it, scope) {} })
    return rememberSaveable(saver = saver) { ComposerState(draft, scope) {} }
}

/**
 * The chat's composer where what is written goes to a program rather than an agent: the terminal and
 * the Mac's screen. Send hands the text over, and the field empties once [onSend] says it was taken; a
 * refusal leaves the draft as it was. The mic dictates into it, with the folder's names when there is
 * one. No model, images or slash commands: the program has none of those; [attach] may stand where
 * `+` would.
 */
@Composable
fun PromptBar(
    id: String,
    state: ComposerState,
    enabled: Boolean,
    folder: PromptFolder?,
    onSend: suspend (String) -> Boolean,
    modifier: Modifier = Modifier,
    attach: (@Composable () -> Unit)? = null,
) {
    val haptics = LocalHapticFeedback.current
    val focus = LocalFocusManager.current
    var sending by remember { mutableStateOf(false) }
    val send by rememberUpdatedState {
        val text = state.input.text.toString()
        if (enabled && !sending && text.isNotBlank()) {
            haptics.perform(Haptic.Send)
            focus.clearFocus()
            sending = true
            state.handOver(text, onSend) { sending = false }
        }
    }
    val actions = remember(state) {
        ComposerActions(onPress = { send() }, onImage = {}, onNoImage = {}, settings = SettingActions({ _, _ -> }, {}, { _, _ -> }))
    }
    val place by rememberUpdatedState(folder)
    val dictation = LocalDictation.current
    val hook = remember(dictation, id, state) {
        dictation?.let { voice ->
            val target = DictationTarget(
                id = id,
                sources = {
                    val here = place
                    if (here == null) {
                        DictationSources(emptyList(), null, null, null, emptyList())
                    } else {
                        val (listing, git) = voice.glance.look(here.machine, here.machineId, here.cwd)
                        DictationSources(emptyList(), listing, git, here.cwd, emptyList())
                    }
                },
                insert = state::appendDictated,
                send = { send() },
            )
            DictationHook(voice, target, openVoiceSettings = null)
        }
    }
    Composer(
        state = state,
        command = null,
        images = emptyList(),
        look = ComposerLook(
            placeholder = stringResource(R.string.composer_placeholder),
            button = sendButton(running = false, hasInput = state.input.text.isNotBlank(), modes = listOf(PromptMode.START), controllable = enabled && !sending),
            images = false,
            settings = ComposerSettings(),
        ),
        actions = actions,
        modifier = modifier,
        dictation = hook,
        attach = attach,
    )
}
