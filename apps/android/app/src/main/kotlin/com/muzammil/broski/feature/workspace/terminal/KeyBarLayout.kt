package com.muzammil.broski.feature.workspace.terminal

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import com.muzammil.broski.R
import com.muzammil.broski.terminal.Key
import kotlinx.serialization.SerializationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * A key the terminal's key bar can carry. The groups open a menu of their keys, or, for the
 * characters when they are expanded, show each one as its own key.
 */
enum class KeyBarKey(
    @param:StringRes val title: Int,
    @param:DrawableRes val icon: Int,
    val caption: String?,
    val key: Key?,
    val repeats: Boolean = false,
) {
    Escape(R.string.terminal_key_escape, R.drawable.ic_key_escape, "esc", Key.Escape),
    Control(R.string.terminal_key_ctrl, R.drawable.ic_key_control, "ctrl", null),
    Option(R.string.terminal_key_option, R.drawable.ic_key_option, "alt", null),
    Tab(R.string.terminal_key_tab, R.drawable.ic_keyboard_tab, "tab", Key.Tab),
    Left(R.string.terminal_key_left, R.drawable.ic_keyboard_arrow_left, null, Key.ArrowLeft, repeats = true),
    Up(R.string.terminal_key_up, R.drawable.ic_keyboard_arrow_up, null, Key.ArrowUp, repeats = true),
    Down(R.string.terminal_key_down, R.drawable.ic_keyboard_arrow_down, null, Key.ArrowDown, repeats = true),
    Right(R.string.terminal_key_right, R.drawable.ic_keyboard_arrow_right, null, Key.ArrowRight, repeats = true),
    Characters(R.string.terminal_key_characters, R.drawable.ic_key_characters, "#$", null),
    ControlKeys(R.string.terminal_key_control_keys, R.drawable.ic_key_control_keys, "^C", null),
    FunctionKeys(R.string.terminal_key_function_keys, R.drawable.ic_key_function, "F1", null),
    Home(R.string.terminal_key_home, R.drawable.ic_key_home, "home", Key.Home),
    End(R.string.terminal_key_end, R.drawable.ic_key_end, "end", Key.End),
    PageUp(R.string.terminal_key_page_up, R.drawable.ic_key_page_up, "pgup", Key.PageUp, repeats = true),
    PageDown(R.string.terminal_key_page_down, R.drawable.ic_key_page_down, "pgdn", Key.PageDown, repeats = true),
    Paste(R.string.terminal_paste, R.drawable.ic_content_paste, null, null),
    Backspace(R.string.terminal_key_backspace, R.drawable.ic_key_backspace, null, Key.Backspace, repeats = true),
    Delete(R.string.terminal_key_delete, R.drawable.ic_key_delete, null, Key.Delete, repeats = true),
    Enter(R.string.terminal_key_return, R.drawable.ic_key_return, "ret", Key.Enter),
}

/** The bar's sections, laid left to right in the person's order. */
enum class KeyBarSection(@param:StringRes val title: Int, val keys: List<KeyBarKey>) {
    Primary(R.string.terminal_section_primary, listOf(KeyBarKey.Escape, KeyBarKey.Control, KeyBarKey.Option, KeyBarKey.Tab)),
    Arrows(R.string.terminal_section_arrows, listOf(KeyBarKey.Left, KeyBarKey.Up, KeyBarKey.Down, KeyBarKey.Right)),
    Groups(R.string.terminal_section_groups, listOf(KeyBarKey.Characters, KeyBarKey.ControlKeys, KeyBarKey.FunctionKeys)),
    Navigation(R.string.terminal_section_navigation, listOf(KeyBarKey.Home, KeyBarKey.End, KeyBarKey.PageUp, KeyBarKey.PageDown)),
    Editing(R.string.terminal_section_editing, listOf(KeyBarKey.Paste, KeyBarKey.Backspace, KeyBarKey.Delete, KeyBarKey.Enter)),
}

/** One thing on the bar, in order: a key, or a character of the expanded characters group. */
sealed interface KeyBarItem {
    data class Of(val key: KeyBarKey) : KeyBarItem

    data class Character(val text: String) : KeyBarItem
}

/**
 * Which keys the bar shows and in what order. Stored as JSON; a stored layout missing a section
 * (one added later) gets it at the end, so an update never hides a new key.
 */
data class KeyBarLayout(
    val order: List<KeyBarSection>,
    val hidden: Set<KeyBarKey>,
    val expandsCharacters: Boolean,
    /** The characters shown when expanded, in the order of [ALL_CHARACTERS]. */
    val characters: List<String>,
) {
    val items: List<KeyBarItem>
        get() = order.flatMap { it.keys }.filter { it !in hidden }.flatMap { key ->
            if (key == KeyBarKey.Characters && expandsCharacters) characters.map { KeyBarItem.Character(it) } else listOf(KeyBarItem.Of(key))
        }

    fun shows(key: KeyBarKey) = key !in hidden

    fun with(key: KeyBarKey, shown: Boolean) = copy(hidden = if (shown) hidden - key else hidden + key)

    fun with(character: String, shown: Boolean): KeyBarLayout {
        val kept = if (shown) characters.toSet() + character else characters.toSet() - character
        return copy(characters = ALL_CHARACTERS.filter { it in kept })
    }

    fun moved(from: Int, to: Int): KeyBarLayout = copy(order = order.toMutableList().apply { add(to, removeAt(from)) })

    fun encoded(): String = Json.encodeToString(Stored.serializer(), Stored(order.map { it.name }, hidden.map { it.name }, expandsCharacters, characters))

    /** As stored: names, so a key or section this build does not know is left out, not a failure. */
    @Serializable
    private data class Stored(val order: List<String>, val hidden: List<String>, val expandsCharacters: Boolean, val characters: List<String>)

    companion object {
        /** Every character the characters group offers. */
        val ALL_CHARACTERS = listOf(
            "~", "|", "/", "\\", "-", "_", "$", "*", "`", "'", "\"", ":", ";", "<", ">",
            "{", "}", "[", "]", "(", ")", "&", "!", "#", "@", "%", "^", "=", "+", "?",
        )

        val Standard = KeyBarLayout(
            order = listOf(KeyBarSection.Primary, KeyBarSection.Groups, KeyBarSection.Editing, KeyBarSection.Arrows, KeyBarSection.Navigation),
            hidden = setOf(
                KeyBarKey.Left, KeyBarKey.Up, KeyBarKey.Down, KeyBarKey.Right, KeyBarKey.Home, KeyBarKey.End,
                KeyBarKey.PageUp, KeyBarKey.PageDown, KeyBarKey.Backspace, KeyBarKey.Delete, KeyBarKey.Enter,
            ),
            expandsCharacters = true,
            characters = listOf("~", "|", "/", "-"),
        )

        /** An unreadable layout is the standard one: nothing in it is worth refusing to start over. */
        fun decoded(stored: String?): KeyBarLayout {
            if (stored.isNullOrEmpty()) return Standard
            val read = try {
                Json.decodeFromString(Stored.serializer(), stored)
            } catch (_: SerializationException) {
                return Standard
            } catch (_: IllegalArgumentException) {
                return Standard
            }
            val order = read.order.mapNotNull { name -> KeyBarSection.entries.firstOrNull { it.name == name } }.distinct()
            return KeyBarLayout(
                order = order + KeyBarSection.entries.filter { it !in order },
                hidden = read.hidden.mapNotNull { name -> KeyBarKey.entries.firstOrNull { it.name == name } }.toSet(),
                expandsCharacters = read.expandsCharacters,
                characters = read.characters.toSet().let { kept -> ALL_CHARACTERS.filter { it in kept } },
            )
        }
    }
}
