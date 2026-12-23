package space.sydear.agent.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import space.sydear.agent.SydearApp
import space.sydear.agent.device.AndroidDeviceBridge
import space.sydear.agent.device.DeviceCapability
import space.sydear.agent.device.DevicePermissionStatus

@Composable
fun DevicePermissionsSection(
    app: SydearApp,
    bridge: AndroidDeviceBridge,
    onPickFolder: () -> Unit,
) {
    val context = LocalContext.current
    var tick by remember { mutableIntStateOf(0) }
    val statuses = remember(tick) { bridge.statuses() }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        tick++
    }
    Column(Modifier.fillMaxWidth()) {
        Text("สิทธิ์การเข้าถึงอุปกรณ์", fontWeight = androidx.compose.ui.text.font.FontWeight.Bold)
        Text("จัดการสิทธิ์ทั้งหมดได้ที่นี่ เปิดหรือปิดเมื่อไหร่ก็ได้", color = TextMuted, fontSize = 12.sp)
        Spacer(Modifier.height(8.dp))
        statuses.forEach { status ->
            PermissionRow(
                status = status,
                onGrant = {
                    when (status.capability) {
                        DeviceCapability.LOCATION -> permissionLauncher.launch(
                            arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                        )
                        DeviceCapability.CALENDAR_READ -> permissionLauncher.launch(arrayOf(Manifest.permission.READ_CALENDAR))
                        DeviceCapability.CALENDAR_WRITE -> permissionLauncher.launch(
                            arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
                        )
                        DeviceCapability.NOTIFICATIONS_POST -> {
                            if (Build.VERSION.SDK_INT >= 33) permissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
                            else tick++
                        }
                        DeviceCapability.NOTIFICATION_LISTENER -> {
                            context.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        }
                        DeviceCapability.FILES_FOLDER -> onPickFolder()
                    }
                },
                onRefresh = { tick++ },
            )
        }
        // Camera + install-updates are managed here too (also asked on first run).
        val cameraGranted = androidx.core.content.ContextCompat.checkSelfPermission(
            context, Manifest.permission.CAMERA,
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("กล้อง")
                Text(if (cameraGranted) "อนุญาตแล้ว" else "ยังไม่อนุญาต", color = if (cameraGranted) AccentSoft else TextMuted, fontSize = 12.sp)
                Text("ถ่ายรูปแล้วแนบส่งในแชตให้ผู้ช่วยช่วยดู", color = TextMuted, fontSize = 12.sp)
            }
            if (!cameraGranted) {
                Button(onClick = { permissionLauncher.launch(arrayOf(Manifest.permission.CAMERA)) }) { Text("อนุญาต") }
            }
        }
        val installGranted = space.sydear.agent.update.AppUpdater.canInstall(context)
        Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("ติดตั้งอัปเดตจากแอปนี้")
                Text(if (installGranted) "อนุญาตแล้ว" else "ยังไม่อนุญาต", color = if (installGranted) AccentSoft else TextMuted, fontSize = 12.sp)
                Text("ให้แอปติดตั้งเวอร์ชันใหม่ของตัวเองได้เมื่อท่านกดอัปเดต", color = TextMuted, fontSize = 12.sp)
            }
            if (!installGranted) {
                Button(onClick = { space.sydear.agent.update.AppUpdater.openInstallPermissionSettings(context) }) {
                    Text("เปิดหน้าตั้งค่า")
                }
            }
        }
        if (!app.store.deviceFolderUri.isNullOrBlank()) {
            Text("โฟลเดอร์ที่เลือกพร้อมให้ผู้ช่วยอ่านและบันทึกไฟล์", color = TextMuted, fontSize = 12.sp, modifier = Modifier.padding(top = 4.dp))
        }
    }
}

@Composable
private fun PermissionRow(
    status: DevicePermissionStatus,
    onGrant: () -> Unit,
    onRefresh: () -> Unit,
) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(status.label)
            Text(if (status.granted) "อนุญาตแล้ว" else "ยังไม่อนุญาต", color = if (status.granted) AccentSoft else TextMuted, fontSize = 12.sp)
            Text(status.detail, color = TextMuted, fontSize = 12.sp)
        }
        if (status.granted) {
            TextButton(onClick = onRefresh) { Text("รีเฟรช") }
        } else {
            Button(onClick = onGrant) {
                Text(
                    when (status.capability) {
                        DeviceCapability.NOTIFICATION_LISTENER -> "เปิดหน้าตั้งค่า"
                        DeviceCapability.FILES_FOLDER -> "เลือกโฟลเดอร์"
                        else -> "อนุญาต"
                    },
                )
            }
        }
    }
}
