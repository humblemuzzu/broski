package com.muzammil.broski.feature.settings

import android.content.Intent
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.muzammil.broski.R
import com.muzammil.broski.core.AppCore
import com.muzammil.broski.core.settings.VoiceEngine
import com.muzammil.broski.core.settings.VoiceSettings
import com.muzammil.broski.design.Banner
import com.muzammil.broski.design.BannerStyle
import com.muzammil.broski.design.Grouped
import com.muzammil.broski.design.Haptic
import com.muzammil.broski.design.IosText
import com.muzammil.broski.design.Orb
import com.muzammil.broski.design.orb.OrbState
import com.muzammil.broski.design.perform
import uniffi.broski_core.DictationEngine
import uniffi.broski_core.dictationLanguages

/** Settings › Voice: the speech model and its key, the spoken language, sending after dictating, project words, and the person's own words. */
@Composable
fun VoiceSettingsScreen(core: AppCore, onBack: () -> Unit) {
    val viewModel = viewModel { VoiceSettingsViewModel(core.settingsStore, core.settings, core.dictation) }
    val state by viewModel.state.collectAsStateWithLifecycle()
    SettingsPage(stringResource(R.string.voice_title), onBack) {
        item(key = "model") { ModelSection(state.voice.engine, viewModel) }
        item(key = "key") { KeySection(state, viewModel) }
        dictation(state.voice, viewModel)
        words(state.voice.dictionary, viewModel)
    }
}

@Composable
private fun ModelSection(engine: VoiceEngine, viewModel: VoiceSettingsViewModel) {
    FormHeader(stringResource(R.string.voice_model))
    FormMenuRow(
        0, 1, stringResource(R.string.voice_model),
        options = VoiceEngine.entries,
        selected = engine,
        label = { stringResource(it.label) },
        onSelect = viewModel::setEngine,
    )
}

@get:StringRes
private val VoiceEngine.label: Int
    get() = when (this) {
        VoiceEngine.Grok -> R.string.voice_engine_grok
        VoiceEngine.Gemini -> R.string.voice_engine_gemini
    }

@get:StringRes
private val VoiceEngine.keyLabel: Int
    get() = if (this == VoiceEngine.Gemini) R.string.voice_key else R.string.voice_key_xai

@get:StringRes
private val VoiceEngine.keyField: Int
    get() = if (this == VoiceEngine.Gemini) R.string.voice_key_field else R.string.voice_key_field_xai

@get:StringRes
private val VoiceEngine.keyChecking: Int
    get() = if (this == VoiceEngine.Gemini) R.string.voice_key_checking else R.string.voice_key_checking_xai

@get:StringRes
private val VoiceEngine.keyGet: Int
    get() = if (this == VoiceEngine.Gemini) R.string.voice_key_get else R.string.voice_key_get_xai

@get:StringRes
private val VoiceEngine.keyFooter: Int
    get() = if (this == VoiceEngine.Gemini) R.string.voice_key_footer else R.string.voice_key_footer_xai

@StringRes
private fun VoiceEngine.checkedMessage(): Int =
    if (this == VoiceEngine.Gemini) R.string.voice_key_checked else R.string.voice_key_checked_xai

@StringRes
private fun VoiceEngine.uncheckedMessage(): Int =
    if (this == VoiceEngine.Gemini) R.string.voice_key_unchecked else R.string.voice_key_unchecked_xai

private fun VoiceEngine.keysUrl(): String =
    if (this == VoiceEngine.Gemini) KEYS_URL_GEMINI else KEYS_URL_XAI

@Composable
private fun KeySection(state: VoiceUiState, viewModel: VoiceSettingsViewModel) {
    val context = LocalContext.current
    val engine = state.voice.engine
    var entry by rememberSaveable(engine.stored) { mutableStateOf("") }
    val key = state.key
    val note = (state.status as? KeyStatus.Said)?.let { stringResource(it.message) }
    FormHeader(stringResource(if (engine == VoiceEngine.Gemini) R.string.voice_google else R.string.voice_xai))
    if (key != null) {
        val count = if (note != null) 3 else 2
        FormValueRow(0, count, stringResource(engine.keyLabel), masked(key))
        FormButtonRow(1, count, stringResource(R.string.voice_key_remove), viewModel::removeKey, destructive = true)
        note?.let { NoteRow(2, count, it) }
    } else {
        val checking = state.status == KeyStatus.Checking
        val save = { viewModel.saveKey(entry) { entry = "" } }
        val count = if (note != null) 4 else 3
        FormTextField(
            0, count, entry,
            onValueChange = {
                entry = it
                viewModel.clearStatus()
            },
            placeholder = stringResource(engine.keyField),
            onDone = save,
            secure = true,
        )
        if (checking) {
            FormRow(1, count) {
                Orb(OrbState.CONNECTING)
                Text(stringResource(engine.keyChecking), style = IosText.body, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            FormButtonRow(1, count, stringResource(R.string.voice_key_save), save, enabled = entry.isNotBlank())
        }
        FormButtonRow(2, count, stringResource(engine.keyGet), onClick = {
            context.startActivity(Intent(Intent.ACTION_VIEW, engine.keysUrl().toUri()))
        })
        note?.let { NoteRow(3, count, it) }
    }
    (state.status as? KeyStatus.Failed)?.let { failed ->
        Banner(
            BannerStyle.Error,
            stringResource(failed.problem.message),
            modifier = Modifier.padding(horizontal = Grouped.margin).padding(top = 12.dp),
            detail = failed.problem.detail,
        )
    }
    FormFooter(stringResource(engine.keyFooter))
}

@Composable
private fun NoteRow(index: Int, count: Int, text: String) {
    FormRow(index, count) {
        Text(text, style = IosText.footnote, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

private fun LazyListScope.dictation(voice: VoiceSettings, viewModel: VoiceSettingsViewModel) {
    item(key = "dictation") {
        val engine = if (voice.engine == VoiceEngine.Gemini) DictationEngine.GEMINI else DictationEngine.GROK
        val languages = remember(voice.engine) { dictationLanguages(engine) }
        val selected = if (voice.engine == VoiceEngine.Gemini) voice.geminiLanguage else voice.language
        val formats = languages.firstOrNull { it.code == selected }?.formats == true
        val detect = stringResource(R.string.voice_language_detect)
        FormHeader(stringResource(R.string.voice_dictation))
        FormMenuRow(
            0, 3, stringResource(R.string.voice_language),
            options = listOf<String?>(null) + languages.map { it.code },
            selected = selected,
            label = { code -> languages.firstOrNull { it.code == code }?.name ?: detect },
            onSelect = viewModel::setLanguage,
        )
        FormToggle(1, 3, stringResource(R.string.voice_send_after), voice.sendAfterDictating, viewModel::setSendAfter)
        FormToggle(2, 3, stringResource(R.string.voice_project_words), voice.projectWords, viewModel::setProjectWords)
        FormFooter(
            stringResource(if (formats) R.string.voice_language_formats else R.string.voice_language_plain) + " " +
                stringResource(R.string.voice_project_words_footer),
        )
    }
}

private fun LazyListScope.words(words: List<String>, viewModel: VoiceSettingsViewModel) {
    item(key = "words") { FormHeader(stringResource(R.string.voice_words)) }
    val count = words.size + 1
    words.forEachIndexed { index, word ->
        item(key = "word:$word") { WordRow(index, count, word) { viewModel.removeWord(word) } }
    }
    item(key = "word-entry") {
        WordEntry(words.size, count, words, viewModel::addWord)
        FormFooter(stringResource(R.string.voice_words_body))
    }
}

/** A word of the person's own; swiped toward the start it is deleted, as iOS's list deletes. */
@Composable
private fun WordRow(index: Int, count: Int, word: String, onDelete: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    val swipe = rememberSwipeToDismissBoxState()
    val delete = stringResource(R.string.voice_words_delete)
    SwipeToDismissBox(
        state = swipe,
        enableDismissFromStartToEnd = false,
        onDismiss = {
            haptics.perform(Haptic.Warning)
            onDelete()
        },
        backgroundContent = {
            if (swipe.dismissDirection != SwipeToDismissBoxValue.Settled) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .padding(horizontal = Grouped.margin)
                        .background(MaterialTheme.colorScheme.error, Grouped.shape(index, count))
                        .padding(horizontal = 20.dp),
                    contentAlignment = Alignment.CenterEnd,
                ) {
                    Text(delete, style = IosText.body.copy(fontWeight = FontWeight.SemiBold), color = Color.White)
                }
            }
        },
        modifier = Modifier.semantics { customActions = listOf(CustomAccessibilityAction(delete) { onDelete(); true }) },
    ) {
        FormRow(index, count) { Text(word, style = IosText.body) }
    }
}

@Composable
private fun WordEntry(index: Int, count: Int, words: List<String>, onAdd: (String) -> Unit) {
    var entry by rememberSaveable { mutableStateOf("") }
    val word = entry.trim()
    val canAdd = word.isNotEmpty() && word.length <= VoiceSettingsViewModel.MAX_WORD && words.none { it.equals(word, ignoreCase = true) }
    val add = {
        if (canAdd) {
            onAdd(entry)
            entry = ""
        }
    }
    FormTextField(
        index, count, entry,
        onValueChange = { if (it.length <= VoiceSettingsViewModel.MAX_WORD) entry = it },
        placeholder = stringResource(R.string.voice_words_add),
        onDone = add,
    ) {
        Text(
            stringResource(R.string.voice_words_add_action),
            style = IosText.body,
            color = if (canAdd) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.6f),
            modifier = Modifier.clickable(enabled = canAdd, role = Role.Button, onClick = add).padding(vertical = 6.dp),
        )
    }
}

/** `AIza…7Q2f`, or `xai-…7Q2f`: enough to tell keys apart, never the key. */
internal fun masked(key: String): String {
    if (key.startsWith("xai-") && key.length > 8) return "xai-…${key.takeLast(4)}"
    return if (key.length > 8) "${key.take(4)}…${key.takeLast(4)}" else "…${key.takeLast(4)}"
}

private const val KEYS_URL_GEMINI = "https://aistudio.google.com/app/apikey"
private const val KEYS_URL_XAI = "https://console.x.ai/team/default/api-keys"
