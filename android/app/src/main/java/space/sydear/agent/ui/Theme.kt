package space.sydear.agent.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color

data class SydearPalette(
    val background: Color,
    val surface: Color,
    val assistantBubble: Color,
    val userBubble: Color,
    val userText: Color,
    val textPrimary: Color,
    val textMuted: Color,
    val accent: Color,
    val accentSoft: Color,
    val danger: Color,
    val composerSurface: Color,
    val composerBorder: Color,
    val sendEnabled: Color,
    val sendEnabledIcon: Color,
    val sendDisabled: Color,
    val sendDisabledIcon: Color,
    val plusButton: Color,
    val hairline: Color,
    val isDark: Boolean,
)

val DarkPalette = SydearPalette(
    background = Color(0xFF0D1117),
    surface = Color(0xFF161B22),
    assistantBubble = Color(0xFF161B22),
    userBubble = Color(0xFF262D3D),
    userText = Color(0xFFF8FAFC),
    textPrimary = Color(0xFFE6EDF3),
    textMuted = Color(0xFF8B949E),
    accent = Color(0xFF7C3AED),
    accentSoft = Color(0xFFA78BFA),
    danger = Color(0xFFF85149),
    composerSurface = Color(0xFF171B26),
    composerBorder = Color(0xFF2A3142),
    sendEnabled = Color(0xFFF8FAFC),
    sendEnabledIcon = Color(0xFF111318),
    sendDisabled = Color(0xFF2A3142),
    sendDisabledIcon = Color(0xFF8B949E),
    plusButton = Color(0xFF2A3142),
    hairline = Color(0xFF2A3142),
    isDark = true,
)

val LightPalette = SydearPalette(
    background = Color(0xFFFFFFFF),
    surface = Color(0xFFF5F3FF),
    assistantBubble = Color(0xFFF3F0FF),
    userBubble = Color(0xFF111318),
    userText = Color(0xFFFFFFFF),
    textPrimary = Color(0xFF111318),
    textMuted = Color(0xFF6B7280),
    accent = Color(0xFF7C3AED),
    accentSoft = Color(0xFF6D28D9),
    danger = Color(0xFFDC2626),
    composerSurface = Color(0xFFFFFFFF),
    composerBorder = Color(0xFFE5E7EB),
    sendEnabled = Color(0xFF111318),
    sendEnabledIcon = Color(0xFFFFFFFF),
    sendDisabled = Color(0xFFE5E7EB),
    sendDisabledIcon = Color(0xFF9CA3AF),
    plusButton = Color(0xFFF3F0FF),
    hairline = Color(0xFFE5E7EB),
    isDark = false,
)

val LocalSydearColors = staticCompositionLocalOf { LightPalette }

val Obsidian: Color @Composable get() = LocalSydearColors.current.background
val SurfaceDark: Color @Composable get() = LocalSydearColors.current.surface
val Accent: Color @Composable get() = LocalSydearColors.current.accent
val AccentSoft: Color @Composable get() = LocalSydearColors.current.accentSoft
val TextPrimary: Color @Composable get() = LocalSydearColors.current.textPrimary
val TextMuted: Color @Composable get() = LocalSydearColors.current.textMuted
val Danger: Color @Composable get() = LocalSydearColors.current.danger
val ComposerSurface: Color @Composable get() = LocalSydearColors.current.composerSurface
val ComposerBorder: Color @Composable get() = LocalSydearColors.current.composerBorder
val UserBubble: Color @Composable get() = LocalSydearColors.current.userBubble

@Composable
fun SydearTheme(themeMode: String = "light", content: @Composable () -> Unit) {
    val dark = space.sydear.agent.agent.resolveDarkTheme(themeMode, isSystemInDarkTheme())
    val palette = if (dark) DarkPalette else LightPalette
    val scheme = if (dark) {
        darkColorScheme(
            primary = palette.accent,
            onPrimary = Color.White,
            background = palette.background,
            surface = palette.surface,
            onBackground = palette.textPrimary,
            onSurface = palette.textPrimary,
            secondary = palette.accentSoft,
            error = palette.danger,
        )
    } else {
        lightColorScheme(
            primary = palette.accent,
            onPrimary = Color.White,
            background = palette.background,
            surface = palette.surface,
            onBackground = palette.textPrimary,
            onSurface = palette.textPrimary,
            secondary = palette.accentSoft,
            error = palette.danger,
        )
    }
    CompositionLocalProvider(LocalSydearColors provides palette) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}
