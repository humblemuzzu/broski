package com.muzammil.broski.feature.settings

import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.muzammil.broski.R
import com.muzammil.broski.core.settings.AppSettings
import com.muzammil.broski.core.settings.SettingsStore
import com.muzammil.broski.core.settings.VoiceEngine
import com.muzammil.broski.core.settings.VoiceSettings
import com.muzammil.broski.core.voice.Dictation
import com.muzammil.broski.core.voice.DictationProblem
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** What checking or saving the key last said. */
sealed interface KeyStatus {
    data object None : KeyStatus

    data object Checking : KeyStatus

    data class Said(@param:StringRes val message: Int) : KeyStatus

    data class Failed(val problem: DictationProblem) : KeyStatus
}

data class VoiceUiState(val voice: VoiceSettings, val key: String?, val status: KeyStatus)

/** Settings › Voice: the chosen model's key goes through [Dictation], which checks it first; the rest is local preferences. */
class VoiceSettingsViewModel(private val store: SettingsStore, settings: StateFlow<AppSettings?>, private val dictation: Dictation) : ViewModel() {
    private val status = MutableStateFlow<KeyStatus>(KeyStatus.None)
    private val keys = combine(dictation.xaiKey, dictation.geminiKey) { xai, gemini -> xai to gemini }

    private val initialVoice = settings.value?.voice ?: VoiceSettings()
    private val initialKey = if (initialVoice.engine == VoiceEngine.Grok) dictation.xaiKey.value else dictation.geminiKey.value

    val state: StateFlow<VoiceUiState> = combine(settings, keys, status) { current, pair, said ->
        val voice = current?.voice ?: VoiceSettings()
        val key = if (voice.engine == VoiceEngine.Grok) pair.first else pair.second
        VoiceUiState(voice, key, said)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), VoiceUiState(initialVoice, initialKey, KeyStatus.None))

    /** Saves [entry] once the chosen service took it, or when it could not be reached to say, then calls [saved]. */
    fun saveKey(entry: String, saved: () -> Unit) {
        if (entry.isBlank() || status.value == KeyStatus.Checking) return
        val engine = state.value.voice.engine
        status.value = KeyStatus.Checking
        viewModelScope.launch {
            status.value = when (val outcome = dictation.saveKey(entry, engine)) {
                Dictation.KeyOutcome.Checked -> KeyStatus.Said(engine.checkedMessage()).also { saved() }
                is Dictation.KeyOutcome.Unchecked -> KeyStatus.Said(engine.uncheckedMessage()).also { saved() }
                is Dictation.KeyOutcome.Refused -> KeyStatus.Failed(outcome.problem)
            }
        }
    }

    fun removeKey() {
        val engine = state.value.voice.engine
        viewModelScope.launch {
            status.value = try {
                dictation.removeKey(engine)
                KeyStatus.None
            } catch (error: IOException) {
                KeyStatus.Failed(DictationProblem(R.string.voice_key_not_removed, error.message, DictationProblem.Fix.None))
            }
        }
    }

    fun setEngine(engine: VoiceEngine) = launch {
        store.setVoiceEngine(engine)
        status.update { if (it is KeyStatus.Checking) it else KeyStatus.None }
    }

    fun setLanguage(code: String?) = launch { store.setVoiceLanguage(state.value.voice.engine, code) }

    fun setSendAfter(enabled: Boolean) = launch { store.setSendAfterDictating(enabled) }

    fun setProjectWords(enabled: Boolean) = launch { store.setProjectWords(enabled) }

    fun addWord(word: String) {
        val trimmed = word.trim()
        val words = state.value.voice.dictionary
        if (trimmed.isEmpty() || trimmed.length > MAX_WORD || words.any { it.equals(trimmed, ignoreCase = true) }) return
        launch { store.setDictionary(words + trimmed) }
    }

    fun removeWord(word: String) = launch { store.setDictionary(state.value.voice.dictionary - word) }

    fun clearStatus() = status.update { if (it is KeyStatus.Checking) it else KeyStatus.None }

    private fun launch(block: suspend () -> Unit) {
        viewModelScope.launch { block() }
    }

    companion object {
        const val MAX_WORD = 50
    }
}

@StringRes
private fun VoiceEngine.checkedMessage(): Int =
    if (this == VoiceEngine.Gemini) R.string.voice_key_checked else R.string.voice_key_checked_xai

@StringRes
private fun VoiceEngine.uncheckedMessage(): Int =
    if (this == VoiceEngine.Gemini) R.string.voice_key_unchecked else R.string.voice_key_unchecked_xai
