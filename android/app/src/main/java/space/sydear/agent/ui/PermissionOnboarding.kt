package space.sydear.agent.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import space.sydear.agent.SydearApp
import space.sydear.agent.update.AppUpdater

private data class PermStep(
    val title: String,
    val detail: String,
    val actionLabel: String,
    val permissions: Array<String> = emptyArray(),
    val special: String = "",
)

@Composable
fun PermissionOnboarding(app: SydearApp, onDone: () -> Unit) {
    val context = LocalContext.current
    var step by remember { mutableIntStateOf(0) }
    var tick by remember { mutableIntStateOf(0) }

    fun granted(s: PermStep): Boolean = when (s.special) {
        "listener" -> NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)
        "install" -> AppUpdater.canInstall(context)
        "folder" -> !app.store.deviceFolderUri.isNullOrBlank()
        else -> s.permissions.all {
            ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED
        }
    }

    val steps = remember {
        listOf(
            PermStep(
                "การแจ้งเตือน",
                "ให้แอปแจ้งเตือนเมื่อผู้ช่วยทำงานเสร็จหรืองานตั้งเวลาทำงาน",
                "อนุญาต",
                if (Build.VERSION.SDK_INT >= 33) arrayOf(Manifest.permission.POST_NOTIFICATIONS) else emptyArray(),
            ),
            PermStep(
                "ตำแหน่ง",
                "ให้ผู้ช่วยรู้ว่าท่านอยู่ที่ไหนเมื่อถามเรื่องสถานที่หรือสภาพอากาศใกล้ตัว",
                "อนุญาต",
                arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
            ),
            PermStep(
                "ปฏิทิน",
                "ให้ผู้ช่วยอ่านและเพิ่มนัดหมายในปฏิทินของท่านได้",
                "อนุญาต",
                arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
            ),
            PermStep(
                "กล้อง",
                "ถ่ายรูปแล้วแนบส่งในแชตให้ผู้ช่วยช่วยดูได้เลย",
                "อนุญาต",
                arrayOf(Manifest.permission.CAMERA),
            ),
            PermStep(
                "อ่านการแจ้งเตือน",
                "ให้ผู้ช่วยเห็นการแจ้งเตือนจากแอปอื่นเมื่อท่านสั่งให้ช่วยดู ต้องเปิดในหน้าตั้งค่าของเครื่อง",
                "เปิดหน้าตั้งค่า",
                special = "listener",
            ),
            PermStep(
                "ไฟล์และโฟลเดอร์",
                "เลือกโฟลเดอร์ให้ผู้ช่วยอ่านและบันทึกไฟล์ในเครื่องของท่าน",
                "เลือกโฟลเดอร์",
                special = "folder",
            ),
            PermStep(
                "ติดตั้งอัปเดตจากแอปนี้",
                "ให้แอปติดตั้งเวอร์ชันใหม่ของตัวเองได้เมื่อท่านกดอัปเดต ต้องเปิดในหน้าตั้งค่าของเครื่อง",
                "เปิดหน้าตั้งค่า",
                special = "install",
            ),
        )
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { tick++ }
    val folderLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenDocumentTree(),
    ) { uri ->
        if (uri != null) {
            try {
                context.contentResolver.takePersistableUriPermission(
                    uri,
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
                )
            } catch (_: Exception) { }
            app.store.deviceFolderUri = uri.toString()
        }
        tick++
    }

    fun finish() {
        app.store.permissionOnboardingDone = true
        onDone()
    }

    val current = steps[step]
    val isGranted = remember(step, tick) { granted(current) }

    Column(
        Modifier.fillMaxSize().background(Obsidian).verticalScroll(rememberScrollState()).padding(24.dp),
    ) {
        Text("ยินดีต้อนรับสู่ SYDEAR Agent", fontWeight = FontWeight.Bold, fontSize = 22.sp)
        Text(
            "ขออนุญาตใช้สิทธิ์ต่อไปนี้ทีละรายการ ข้ามได้ทุกอัน และเปลี่ยนภายหลังได้ในหน้าตั้งค่า",
            color = TextMuted,
            modifier = Modifier.padding(top = 8.dp),
        )
        Spacer(Modifier.height(20.dp))
        Text("ขั้นตอน ${step + 1} จาก ${steps.size}", color = AccentSoft, fontSize = 13.sp)
        Spacer(Modifier.height(8.dp))
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(SurfaceDark).padding(20.dp),
        ) {
            Text(current.title, fontWeight = FontWeight.Bold, fontSize = 19.sp)
            Text(current.detail, color = TextMuted, modifier = Modifier.padding(top = 8.dp))
            if (isGranted) {
                Text("อนุญาตแล้ว", color = AccentSoft, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 12.dp))
            }
            Spacer(Modifier.height(16.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!isGranted) {
                    Button(onClick = {
                        when (current.special) {
                            "listener" -> context.startActivity(
                                Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                            "install" -> AppUpdater.openInstallPermissionSettings(context)
                            "folder" -> folderLauncher.launch(null)
                            else -> if (current.permissions.isEmpty()) tick++
                                else permissionLauncher.launch(current.permissions)
                        }
                    }) { Text(current.actionLabel) }
                }
                Button(onClick = {
                    if (step >= steps.lastIndex) finish() else step++
                }) { Text(if (step >= steps.lastIndex) "เสร็จสิ้น" else if (isGranted) "ถัดไป" else "ข้าม") }
            }
            if (current.special.isNotBlank() && !isGranted) {
                TextButton(onClick = { tick++ }) { Text("เปิดแล้ว ตรวจอีกครั้ง") }
            }
        }
        Spacer(Modifier.height(16.dp))
        TextButton(onClick = { finish() }) { Text("ข้ามทั้งหมด") }
    }
}
