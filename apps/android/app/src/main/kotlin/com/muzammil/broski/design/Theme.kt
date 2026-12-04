package com.muzammil.broski.design

import android.app.Activity
import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MotionScheme
import androidx.compose.material3.Typography
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.core.view.WindowCompat
import com.muzammil.broski.R
import com.muzammil.broski.core.settings.Appearance

/** JetBrains Mono (variable): commands, paths, code and the terminal. */
val MonoFamily = FontFamily(
    Font(R.font.jetbrains_mono, FontWeight.Normal, variationSettings = FontVariation.Settings(FontVariation.weight(400))),
    Font(R.font.jetbrains_mono, FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
    Font(R.font.jetbrains_mono, FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(700))),
)

private val BroskiTypography = Typography()

@Composable
fun isDarkTheme(appearance: Appearance): Boolean = when (appearance) {
    Appearance.System -> isSystemInDarkTheme()
    Appearance.Light -> false
    Appearance.Dark -> true
}

/**
 * Material 3 Expressive with the expressive motion scheme: Broski's neutral ink scheme by default,
 * with optional Android 12+ dynamic wallpaper colours when [dynamicColor] is turned on.
 */
@Composable
fun BroskiTheme(appearance: Appearance, dynamicColor: Boolean = false, content: @Composable () -> Unit) {
    val dark = isDarkTheme(appearance)
    val context = LocalContext.current
    val colors = when {
        dynamicColor && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ->
            if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        dark -> BroskiDarkColors
        else -> BroskiLightColors
    }
    CompositionLocalProvider(LocalSemanticColors provides if (dark) DarkSemanticColors else LightSemanticColors) {
        MaterialExpressiveTheme(
            colorScheme = colors,
            motionScheme = MotionScheme.expressive(),
            typography = BroskiTypography,
        ) {
            CompositionLocalProvider(LocalContentColor provides colors.onSurface, content = content)
        }
    }
}

/**
 * A page that is a dark stage while [active], whatever the app's appearance, as a video player is: the
 * Mac's screen sits on black, so its title, controls and the system bars' icons take the dark scheme.
 * The composition keeps one shape either way, so state under it survives the switch.
 */
@Composable
fun DarkStage(active: Boolean, content: @Composable () -> Unit) {
    val colors = if (active) BroskiDarkColors else MaterialTheme.colorScheme
    val semantic = if (active) DarkSemanticColors else LocalSemanticColors.current
    val view = LocalView.current
    DisposableEffect(active, view) {
        val window = (view.context as? Activity)?.window
        val bars = window?.let { WindowCompat.getInsetsController(it, view) }
        val light = bars?.isAppearanceLightStatusBars to bars?.isAppearanceLightNavigationBars
        if (active && bars != null) {
            bars.isAppearanceLightStatusBars = false
            bars.isAppearanceLightNavigationBars = false
        }
        onDispose {
            if (active && bars != null) {
                light.first?.let { bars.isAppearanceLightStatusBars = it }
                light.second?.let { bars.isAppearanceLightNavigationBars = it }
            }
        }
    }
    CompositionLocalProvider(LocalSemanticColors provides semantic) {
        MaterialExpressiveTheme(colorScheme = colors, motionScheme = MotionScheme.expressive(), typography = BroskiTypography) {
            CompositionLocalProvider(LocalContentColor provides colors.onSurface, content = content)
        }
    }
}

object BroskiTheme {
    val semantic: SemanticColors
        @Composable @ReadOnlyComposable
        get() = LocalSemanticColors.current
}

/** A text style in [MonoFamily], at the size and line height of `style`. */
fun TextStyle.mono(): TextStyle = copy(fontFamily = MonoFamily)
