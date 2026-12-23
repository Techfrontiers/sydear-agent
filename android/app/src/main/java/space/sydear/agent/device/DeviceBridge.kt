package space.sydear.agent.device

import org.json.JSONObject

enum class DeviceCapability {
    LOCATION,
    CALENDAR_READ,
    CALENDAR_WRITE,
    NOTIFICATIONS_POST,
    NOTIFICATION_LISTENER,
    FILES_FOLDER,
}

data class DevicePermissionStatus(
    val capability: DeviceCapability,
    val granted: Boolean,
    val label: String,
    val detail: String,
)

interface DeviceBridge {
    fun statuses(): List<DevicePermissionStatus>
    fun isGranted(capability: DeviceCapability): Boolean
    suspend fun ensure(capability: DeviceCapability): Boolean
    suspend fun getLocation(highAccuracy: Boolean): JSONObject
    suspend fun calendarList(days: Int, limit: Int): JSONObject
    suspend fun calendarCreate(title: String, start: String, end: String?, description: String?, location: String?): JSONObject
    fun notificationsRead(limit: Int): JSONObject
    fun notify(title: String, body: String): JSONObject
    suspend fun filesList(path: String): JSONObject
    suspend fun filesRead(path: String): JSONObject
    suspend fun filesWrite(path: String, content: String): JSONObject
    fun deviceStatus(): JSONObject
}

class UnavailableDeviceBridge : DeviceBridge {
    override fun statuses(): List<DevicePermissionStatus> = emptyList()
    override fun isGranted(capability: DeviceCapability) = false
    override suspend fun ensure(capability: DeviceCapability) = false
    override suspend fun getLocation(highAccuracy: Boolean) =
        JSONObject().put("ok", false).put("error", "อุปกรณ์นี้ยังไม่พร้อมให้ใช้ตำแหน่ง")
    override suspend fun calendarList(days: Int, limit: Int) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้อนุญาตให้เข้าถึงปฏิทิน")
    override suspend fun calendarCreate(title: String, start: String, end: String?, description: String?, location: String?) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้อนุญาตให้เข้าถึงปฏิทิน")
    override fun notificationsRead(limit: Int) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้อนุญาตให้เข้าถึงการแจ้งเตือน")
    override fun notify(title: String, body: String) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้อนุญาตให้ส่งการแจ้งเตือน")
    override suspend fun filesList(path: String) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้เลือกโฟลเดอร์บนเครื่อง")
    override suspend fun filesRead(path: String) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้เลือกโฟลเดอร์บนเครื่อง")
    override suspend fun filesWrite(path: String, content: String) =
        JSONObject().put("ok", false).put("error", "ยังไม่ได้เลือกโฟลเดอร์บนเครื่อง")
    override fun deviceStatus() = JSONObject().put("ok", true).put("platform", "android")
}

fun requiredCapability(toolName: String): DeviceCapability? = when (toolName) {
    "get_location" -> DeviceCapability.LOCATION
    "device_calendar_list" -> DeviceCapability.CALENDAR_READ
    "device_calendar_create" -> DeviceCapability.CALENDAR_WRITE
    "device_notifications_read" -> DeviceCapability.NOTIFICATION_LISTENER
    "device_notify" -> DeviceCapability.NOTIFICATIONS_POST
    "device_files_list", "device_files_read", "device_files_write" -> DeviceCapability.FILES_FOLDER
    else -> null
}

fun missingPermissionMessage(capability: DeviceCapability): String = when (capability) {
    DeviceCapability.LOCATION ->
        "ยังไม่ได้รับสิทธิ์ตำแหน่ง กรุณาอนุญาตตำแหน่งเมื่อระบบถาม หรือเปิดสิทธิ์ที่ ตั้งค่า → สิทธิ์การเข้าถึงอุปกรณ์ แล้วลองใหม่ หรือพิมพ์ชื่อพื้นที่แทน"
    DeviceCapability.CALENDAR_READ, DeviceCapability.CALENDAR_WRITE ->
        "ยังไม่ได้รับสิทธิ์ปฏิทิน กรุณาอนุญาตปฏิทินเมื่อระบบถาม หรือเปิดสิทธิ์ที่ ตั้งค่า → สิทธิ์การเข้าถึงอุปกรณ์ แล้วลองใหม่"
    DeviceCapability.NOTIFICATIONS_POST ->
        "ยังไม่ได้รับสิทธิ์ส่งการแจ้งเตือน กรุณาอนุญาตการแจ้งเตือนเมื่อระบบถาม หรือเปิดสิทธิ์ที่ ตั้งค่า → สิทธิ์การเข้าถึงอุปกรณ์ แล้วลองใหม่"
    DeviceCapability.NOTIFICATION_LISTENER ->
        "ยังไม่ได้เปิดสิทธิ์อ่านการแจ้งเตือน กรุณาเปิดสิทธิ์ที่ ตั้งค่า → สิทธิ์การเข้าถึงอุปกรณ์ → เปิดหน้าตั้งค่าการเข้าถึงการแจ้งเตือน แล้วลองใหม่"
    DeviceCapability.FILES_FOLDER ->
        "ยังไม่ได้เลือกโฟลเดอร์บนเครื่อง กรุณาเลือกโฟลเดอร์ที่ ตั้งค่า → สิทธิ์การเข้าถึงอุปกรณ์ แล้วลองใหม่"
}
