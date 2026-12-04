package com.muzammil.broski.feature.workspace.terminal

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The key bar's stored layout and the terminal's contrast rule, without a device. */
class KeyBarLayoutTest {
    @Test
    fun aFreshBarCarriesThePrimaryKeysTheFirstCharactersAndPaste() {
        val items = KeyBarLayout.decoded(null).items
        assertEquals(KeyBarSection.Primary.keys.map { KeyBarItem.Of(it) }, items.take(4))
        assertTrue(KeyBarItem.Character("~") in items)
        assertTrue(KeyBarItem.Of(KeyBarKey.Paste) in items)
        assertFalse(KeyBarItem.Of(KeyBarKey.Up) in items)
    }

    @Test
    fun aLayoutComesBackAsItWasSaved() {
        val layout = KeyBarLayout.Standard
            .moved(3, 0)
            .with(KeyBarKey.Up, shown = true)
            .with(KeyBarKey.Escape, shown = false)
            .with("{", shown = true)
            .copy(expandsCharacters = false)
        val decoded = KeyBarLayout.decoded(layout.encoded())
        assertEquals(layout, decoded)
        assertEquals(KeyBarItem.Of(KeyBarKey.Up), decoded.items.first())
        assertTrue(KeyBarItem.Of(KeyBarKey.Characters) in decoded.items)
    }

    @Test
    fun aStoredLayoutMissingASectionGetsItAtTheEnd() {
        val older = """{"order":["Editing","Primary","Gone"],"hidden":["Nope"],"expandsCharacters":true,"characters":["/","~"]}"""
        val decoded = KeyBarLayout.decoded(older)
        assertEquals(listOf(KeyBarSection.Editing, KeyBarSection.Primary), decoded.order.take(2))
        assertEquals(KeyBarSection.entries.toSet(), decoded.order.toSet())
        assertEquals(listOf("~", "/"), decoded.characters)
    }

    @Test
    fun aDamagedLayoutIsTheStandardOne() {
        assertEquals(KeyBarLayout.Standard, KeyBarLayout.decoded("{not json"))
    }

    @Test
    fun textTooCloseToItsBackgroundTurnsToBlackOrWhiteAndReadableTextStays() {
        val darkPage = 0xFF1A1B26.toInt()
        val darkBlue = 0xFF1F2335.toInt()
        assertEquals(0xFFFFFFFF.toInt(), Contrast.readable(darkBlue, darkPage))
        val green = 0xFF9ECE6A.toInt()
        assertEquals(green, Contrast.readable(green, darkPage))
        assertEquals(0xFF000000.toInt(), Contrast.readable(0xFFF0F0F0.toInt(), 0xFFFFFFFF.toInt()))
    }
}
