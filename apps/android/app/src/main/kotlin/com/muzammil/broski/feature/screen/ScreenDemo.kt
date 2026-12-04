package com.muzammil.broski.feature.screen

import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.core.graphics.createBitmap
import com.muzammil.broski.BuildConfig

/**
 * A drawn stand-in for a Mac's desktop, so the screen's controls can be looked at on an emulator
 * whose Mac offers no Screen Sharing: start the app with `--ez screen_demo true`. Debug builds only.
 */
object ScreenDemo {
    const val EXTRA = "screen_demo"

    var isOn = false
        set(value) {
            field = value && BuildConfig.DEBUG
        }

    fun desktop(): ImageBitmap {
        val bitmap = createBitmap(1512, 982)
        val canvas = Canvas(bitmap)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.shader = LinearGradient(0f, 0f, 1512f, 982f, 0xFF383838.toInt(), 0xFF1A212E.toInt(), Shader.TileMode.CLAMP)
        canvas.drawRect(0f, 0f, 1512f, 982f, paint)
        paint.shader = null
        paint.color = 0x59000000
        canvas.drawRect(0f, 0f, 1512f, 30f, paint)
        text(canvas, "  Finder     File     Edit     View     Go     Window     Help", 12f, 21f, 15f)
        text(canvas, "Fri 9:41", 1422f, 21f, 15f)
        window(canvas, RectF(120f, 110f, 880f, 580f), "Terminal", dark = true)
        listOf("sam@studio ~/broski % git status", "On branch main", "nothing to commit, working tree clean", "sam@studio ~/broski % ")
            .forEachIndexed { index, line -> text(canvas, line, 145f, 186f + index * 26f, 17f, mono = true) }
        window(canvas, RectF(640f, 300f, 1340f, 740f), "Projects", dark = false)
        paint.color = 0x2EFFFFFF
        canvas.drawRoundRect(RectF(456f, 900f, 1056f, 970f), 22f, 22f, paint)
        repeat(8) { index ->
            val shade = (0xD9 - index * 15)
            paint.color = (0xFF shl 24) or (shade shl 16) or (shade shl 8) or shade
            canvas.drawRoundRect(RectF(474f + index * 72f, 911f, 526f + index * 72f, 963f), 12f, 12f, paint)
        }
        return bitmap.asImageBitmap()
    }

    private fun window(canvas: Canvas, frame: RectF, title: String, dark: Boolean) {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = if (dark) 0xFF1F1F1F.toInt() else 0xFFF5F5F5.toInt()
        canvas.drawRoundRect(frame, 14f, 14f, paint)
        listOf(0xFFFF5F57.toInt(), 0xFFFEBC2E.toInt(), 0xFF28C840.toInt()).forEachIndexed { index, color ->
            paint.color = color
            canvas.drawCircle(frame.left + 24f + index * 22f, frame.top + 22f, 6.5f, paint)
        }
        text(canvas, title, frame.centerX() - 40f, frame.top + 28f, 15f, color = if (dark) 0xFFFFFFFF.toInt() else 0xFF000000.toInt())
    }

    private fun text(canvas: Canvas, string: String, x: Float, y: Float, size: Float, mono: Boolean = false, color: Int = 0xFFFFFFFF.toInt()) {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = color
        paint.textSize = size
        paint.typeface = if (mono) Typeface.MONOSPACE else Typeface.DEFAULT
        canvas.drawText(string, x, y, paint)
    }
}
