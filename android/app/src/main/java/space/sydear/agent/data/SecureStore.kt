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
    }
}
