package space.sydear.agent.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import space.sydear.agent.BuildConfig

data class UpdateInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val notes: String,
    val sha256: String,
) {
    val isNewer: Boolean get() = versionCode > BuildConfig.VERSION_CODE
}

object AppUpdater {
    private val client = OkHttpClient()

    fun parseUpdateJson(json: String): UpdateInfo {
        val o = JSONObject(json)
        return UpdateInfo(
            versionCode = o.optInt("versionCode", 0),
            versionName = o.optString("versionName", ""),
            apkUrl = o.optString("apkUrl", ""),
            notes = o.optString("notes", ""),
            sha256 = o.optString("sha256", ""),
        )
    }

    suspend fun check(baseUrl: String): UpdateInfo = withContext(Dispatchers.IO) {
        val url = baseUrl.trimEnd('/') + "/app/update.json"
        client.newCall(Request.Builder().url(url).build()).execute().use { res ->
            if (!res.isSuccessful) throw IllegalStateException("ตรวจหาอัปเดตไม่สำเร็จ (HTTP ${res.code})")
            parseUpdateJson(res.body?.string().orEmpty())
        }
    }

    /** Downloads the APK, verifies sha256 when provided, returns the local file. */
    suspend fun download(
        context: Context,
        info: UpdateInfo,
        onProgress: (Int) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        require(info.apkUrl.startsWith("https://")) { "ลิงก์ดาวน์โหลดไม่ปลอดภัย" }
        val dir = File(context.cacheDir, "downloads").apply { mkdirs() }
        val out = File(dir, "sydear-agent-${info.versionCode}.apk")
        client.newCall(Request.Builder().url(info.apkUrl).build()).execute().use { res ->
            if (!res.isSuccessful) throw IllegalStateException("ดาวน์โหลดไม่สำเร็จ (HTTP ${res.code})")
            val body = res.body ?: throw IllegalStateException("ดาวน์โหลดไม่สำเร็จ")
            val total = body.contentLength()
            body.byteStream().use { input ->
                out.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    var done = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        done += n
                        if (total > 0) withContext(Dispatchers.Main) { onProgress((done * 100 / total).toInt()) }
                    }
                }
            }
        }
        if (info.sha256.isNotBlank()) {
            val digest = MessageDigest.getInstance("SHA-256")
            out.inputStream().use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    digest.update(buf, 0, n)
                }
            }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actual.equals(info.sha256, ignoreCase = true)) {
                out.delete()
                throw IllegalStateException("ไฟล์ที่ดาวน์โหลดไม่ตรงกับต้นฉบับ ยกเลิกการติดตั้ง")
            }
        }
        out
    }

    fun canInstall(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || context.packageManager.canRequestPackageInstalls()

    /** Opens the system screen where the user allows this app to install updates. */
    fun openInstallPermissionSettings(context: Context) {
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:" + context.packageName),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    }

    /**
     * Opens the system installer for the downloaded APK. Android always asks
     * the user to confirm the install once; that final tap cannot be skipped
     * by a regular app.
     */
    fun launchInstaller(context: Context, apk: File) {
        val uri = FileProvider.getUriForFile(context, context.packageName + ".files", apk)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}
