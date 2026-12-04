package com.muzammil.broski.feature.workspace.terminal

import kotlin.math.pow

/**
 * Text against its background by WCAG's contrast ratio. Below [MINIMUM] (the value the iOS app gives
 * Ghostty's `minimum-contrast`) a colour is replaced by black or white, whichever reads better, so a
 * program's dark blue on a dark theme stays legible; anything above keeps the program's colour.
 */
object Contrast {
    const val MINIMUM = 1.6

    fun readable(foreground: Int, background: Int): Int {
        if (ratio(foreground, background) >= MINIMUM) return foreground
        val alpha = foreground and ALPHA
        return if (ratio(WHITE, background) >= ratio(BLACK, background)) alpha or (WHITE and RGB) else alpha or (BLACK and RGB)
    }

    fun ratio(a: Int, b: Int): Double {
        val (light, dark) = luminance(a).let { la -> luminance(b).let { lb -> maxOf(la, lb) to minOf(la, lb) } }
        return (light + 0.05) / (dark + 0.05)
    }

    private fun luminance(argb: Int): Double {
        fun channel(shift: Int): Double {
            val value = (argb shr shift and 0xFF) / 255.0
            return if (value <= 0.03928) value / 12.92 else ((value + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0)
    }

    private const val ALPHA = 0xFF000000.toInt()
    private const val RGB = 0x00FFFFFF
    private const val WHITE = 0xFFFFFFFF.toInt()
    private const val BLACK = 0xFF000000.toInt()
}
