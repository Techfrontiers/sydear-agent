package space.sydear.agent.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKeys

class SecureStore(context: Context) {
    private val prefs: SharedPreferences

    init {
        val masterKeyAlias = MasterKeys.getOrCreate(MasterKeys.AES256_GCM_SPEC)
        prefs = EncryptedSharedPreferences.create(
            "sydear_secure_prefs",
            masterKeyAlias,
            context,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    var accessToken: String?
        get() = prefs.getString(KEY_TOKEN, null)
        set(value) { prefs.edit().putString(KEY_TOKEN, value).apply() }

    var baseUrl: String
        get() = prefs.getString(KEY_BASE, DEFAULT_BASE) ?: DEFAULT_BASE
        set(value) { prefs.edit().putString(KEY_BASE, value.trim().trimEnd('/')).apply() }

    var notificationsEnabled: Boolean
        get() = prefs.getBoolean(KEY_NOTIF, true)
        set(value) { prefs.edit().putBoolean(KEY_NOTIF, value).apply() }

    var pendingVerifier: String?
        get() = prefs.getString(KEY_VERIFIER, null)
        set(value) { prefs.edit().putString(KEY_VERIFIER, value).apply() }

    var pendingState: String?
        get() = prefs.getString(KEY_STATE, null)
        set(value) { prefs.edit().putString(KEY_STATE, value).apply() }

    var allowAlways: Set<String>
        get() = prefs.getStringSet(KEY_ALLOW, emptySet()) ?: emptySet()
        set(value) { prefs.edit().putStringSet(KEY_ALLOW, value).apply() }

    var deviceFolderUri: String?
        get() = prefs.getString(KEY_FOLDER, null)
        set(value) { prefs.edit().putString(KEY_FOLDER, value).apply() }

    var autoLearnMemory: Boolean
        get() = prefs.getBoolean(KEY_AUTOLEARN, true)
        set(value) { prefs.edit().putBoolean(KEY_AUTOLEARN, value).apply() }

    var persistHistory: Boolean
        get() = prefs.getBoolean(KEY_PERSIST, true)
        set(value) { prefs.edit().putBoolean(KEY_PERSIST, value).apply() }

    var skillClockEnabled: Boolean
        get() = prefs.getBoolean(KEY_SKILL_CLOCK, true)
        set(value) { prefs.edit().putBoolean(KEY_SKILL_CLOCK, value).apply() }

    var skillHelloEnabled: Boolean
        get() = prefs.getBoolean(KEY_SKILL_HELLO, true)
        set(value) { prefs.edit().putBoolean(KEY_SKILL_HELLO, value).apply() }

    var mcpServersJson: String
        get() = prefs.getString(KEY_MCP, "[]") ?: "[]"
        set(value) { prefs.edit().putString(KEY_MCP, value).apply() }

    var permissionOnboardingDone: Boolean
        get() = prefs.getBoolean(KEY_ONBOARDING, false)
        set(value) { prefs.edit().putBoolean(KEY_ONBOARDING, value).apply() }

    var themeMode: String
        get() = prefs.getString(KEY_THEME, "light") ?: "light"
        set(value) { prefs.edit().putString(KEY_THEME, value).apply() }

    fun clearSession() {
        prefs.edit()
            .remove(KEY_TOKEN)
            .remove(KEY_VERIFIER)
            .remove(KEY_STATE)
            .apply()
    }

    companion object {
        const val DEFAULT_BASE = "https://agent.sydear.space"
        private const val KEY_TOKEN = "access_token"
        private const val KEY_BASE = "base_url"
        private const val KEY_NOTIF = "notifications_enabled"
        private const val KEY_VERIFIER = "pkce_verifier"
        private const val KEY_STATE = "oauth_state"
        private const val KEY_ALLOW = "tool_allow_always"
        private const val KEY_FOLDER = "device_folder_uri"
        private const val KEY_AUTOLEARN = "auto_learn_memory"
        private const val KEY_PERSIST = "persist_history"
        private const val KEY_SKILL_CLOCK = "skill_clock"
        private const val KEY_SKILL_HELLO = "skill_hello"
        private const val KEY_MCP = "mcp_servers"
        private const val KEY_THEME = "theme_mode"
        private const val KEY_ONBOARDING = "permission_onboarding_done"
    }
}
