package space.sydear.agent

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import space.sydear.agent.ui.SydearRoot
import space.sydear.agent.ui.SydearTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        val app = application as SydearApp
        setContent {
            SydearTheme {
                SydearRoot(app = app, initialIntent = intent)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val app = application as SydearApp
        setContent {
            SydearTheme {
                SydearRoot(app = app, initialIntent = intent)
            }
        }
    }
}
