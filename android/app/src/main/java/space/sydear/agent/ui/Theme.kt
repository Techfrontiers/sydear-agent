package space.sydear.agent.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val Obsidian = Color(0xFF0D1117)
val SurfaceDark = Color(0xFF161B22)
val Accent = Color(0xFF7C3AED)
val AccentSoft = Color(0xFFA78BFA)
val TextPrimary = Color(0xFFE6EDF3)
val TextMuted = Color(0xFF8B949E)
val Danger = Color(0xFFF85149)

private val scheme = darkColorScheme(
    primary = Accent,
    onPrimary = Color.White,
    background = Obsidian,
    surface = SurfaceDark,
    onBackground = TextPrimary,
    onSurface = TextPrimary,
    secondary = AccentSoft,
    error = Danger,
)

@Composable
fun SydearTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = scheme, content = content)
}
