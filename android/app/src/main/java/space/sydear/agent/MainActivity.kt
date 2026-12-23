package space.sydear.agent

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalView
import androidx.core.view.WindowCompat
import space.sydear.agent.ui.SydearRoot
import space.sydear.agent.ui.SydearTheme
import space.sydear.agent.agent.resolveDarkTheme

class MainActivity : ComponentActivity() {
    private var themeMode by mutableStateOf("system")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as SydearApp
        themeMode = app.store.themeMode
        setContent {
            val dark = resolveDarkTheme(themeMode, isSystemInDarkTheme())
            val view = LocalView.current
            SideEffect {
                val controller = WindowCompat.getInsetsController(window, view)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
            }
            SydearTheme(themeMode = themeMode) {
                SydearRoot(
                    app = app,
                    initialIntent = intent,
                    themeMode = themeMode,
                    onThemeMode = {
                        themeMode = it
                        app.store.themeMode = it
                    },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val app = application as SydearApp
        themeMode = app.store.themeMode
        setContent {
            val dark = resolveDarkTheme(themeMode, isSystemInDarkTheme())
            val view = LocalView.current
            SideEffect {
                val controller = WindowCompat.getInsetsController(window, view)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
            }
            SydearTheme(themeMode = themeMode) {
                SydearRoot(
                    app = app,
                    initialIntent = intent,
                    themeMode = themeMode,
                    onThemeMode = {
                        themeMode = it
                        app.store.themeMode = it
                    },
                )
            }
        }
    }
}
