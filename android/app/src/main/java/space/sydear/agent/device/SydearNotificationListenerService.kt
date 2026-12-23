package space.sydear.agent.device

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

class SydearNotificationListenerService : NotificationListenerService() {
    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        if (sbn.packageName == packageName) return
        val extras = sbn.notification?.extras
        val title = extras?.getCharSequence("android.title")?.toString().orEmpty()
        val text = extras?.getCharSequence("android.text")?.toString()
            ?: extras?.getCharSequence("android.bigText")?.toString().orEmpty()
        val label = try {
            val appInfo = packageManager.getApplicationInfo(sbn.packageName, 0)
            packageManager.getApplicationLabel(appInfo).toString()
        } catch (_: Exception) {
            sbn.packageName
        }
        NotificationRingBuffer.shared.add(
            CapturedNotification(
                packageName = sbn.packageName,
                appLabel = label,
                title = title.take(200),
                text = text.take(500),
                timestamp = sbn.postTime,
            ),
        )
    }
}
