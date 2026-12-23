package space.sydear.agent.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import space.sydear.agent.SydearApp
import space.sydear.agent.agent.TtlFormat
import space.sydear.agent.data.ArtifactItem
import space.sydear.agent.data.ChatSession
import space.sydear.agent.data.FileItem
import space.sydear.agent.data.IdentityInfo
import space.sydear.agent.data.MemoryItem
import space.sydear.agent.data.SettingsInfo
import space.sydear.agent.data.VaultItem
import space.sydear.agent.BuildConfig
import space.sydear.agent.device.AndroidDeviceBridge
import space.sydear.agent.update.AppUpdater
import space.sydear.agent.update.UpdateInfo

@Composable
fun SettingsScreen(
    app: SydearApp,
    deviceBridge: AndroidDeviceBridge,
    onPickFolder: () -> Unit,
    themeMode: String,
    onThemeMode: (String) -> Unit,
    models: List<String>,
    model: String,
    identity: IdentityInfo,
    budget: Int,
    memories: List<MemoryItem>,
    sessions: List<ChatSession>,
    files: List<FileItem>,
    notificationsEnabled: Boolean,
    displayName: String,
    credit: Double?,
    baseUrl: String,
    onModel: (String) -> Unit,
    onIdentity: (String, String) -> Unit,
    onBudget: (Int) -> Unit,
    onMemories: (List<MemoryItem>) -> Unit,
    onNotifications: (Boolean) -> Unit,
    onBaseUrl: (String) -> Unit,
    onOpenSession: (String) -> Unit,
    onNewSession: () -> Unit,
    onDeleteSession: (String) -> Unit,
    onSignOut: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var settings by remember { mutableStateOf<SettingsInfo?>(null) }
    var status by remember { mutableStateOf("") }
    var vault by remember { mutableStateOf(listOf<VaultItem>()) }
    var artifacts by remember { mutableStateOf(listOf<ArtifactItem>()) }
    var routines by remember { mutableStateOf(JSONArray()) }
    var skills by remember { mutableStateOf(JSONArray()) }
    var jobs by remember { mutableStateOf(JSONArray()) }
    var connectors by remember { mutableStateOf(JSONArray()) }
    var drafts by remember { mutableStateOf(JSONArray()) }
    var computeState by remember { mutableStateOf("ยังไม่ได้เชื่อมต่อเครื่อง · ไม่มีค่าใช้จ่ายด้านเครื่อง") }

    suspend fun reload() {
        try { settings = app.api.settings() } catch (_: Exception) { }
        try { vault = app.api.listVault() } catch (_: Exception) { }
        try { artifacts = app.api.listArtifactItems() } catch (_: Exception) { }
        try { routines = app.api.listRoutines() } catch (_: Exception) { }
        try { skills = app.api.listSkills() } catch (_: Exception) { }
        try { jobs = app.api.listJobs() } catch (_: Exception) { }
        try { connectors = app.api.listConnectors() } catch (_: Exception) { }
        try { drafts = app.api.listDrafts() } catch (_: Exception) { }
        try { onMemories(app.api.listMemories()) } catch (_: Exception) { }
    }
    LaunchedEffect(Unit) { reload() }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(20.dp)).background(SurfaceDark).padding(16.dp),
        ) {
            Text("SYDEAR Agent", color = AccentSoft, fontSize = 12.sp)
            Text(displayName.ifBlank { "ผู้ช่วย AI ส่วนตัวของท่าน" }, fontWeight = FontWeight.Bold, fontSize = 20.sp)
            Text(
                if (credit != null) "เครดิตคงเหลือ ${credit.toInt()} · ใช้เครดิต SYDEAR Gateway" else "ใช้เครดิต SYDEAR Gateway",
                color = TextMuted,
                fontSize = 13.sp,
            )
        }
        Spacer(Modifier.height(12.dp))

        SettingsGroup("บัญชีและเครดิต", "เครดิต โมเดล และคีย์เรียกใช้งาน", initiallyOpen = true) {
            SettingsCard("บัญชี", "เครดิตและการออกจากระบบ") {
                Text(displayName)
                if (credit != null) Text("เครดิตคงเหลือ ${credit.toInt()}", color = TextMuted)
                Button(onClick = onSignOut, modifier = Modifier.padding(top = 8.dp)) { Text("ออกจากระบบ") }
            }

            SettingsCard("SYDEAR Gateway / API Key", "คีย์สำหรับเรียกโมเดล") {
                Text(
                    if (settings?.hasSydearKey == true) "มีคีย์แล้ว ${settings?.sydearKeyMask}" else "ยังไม่มีคีย์ SYDEAR Gateway",
                    color = TextMuted,
                )
                var key by remember { mutableStateOf("") }
                OutlinedTextField(key, { key = it }, label = { Text("SYDEAR Gateway API key") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                Row {
                    Button(onClick = {
                        scope.launch {
                            try {
                                settings = app.api.saveSettingsPatch(JSONObject().put("sydearApiKey", key))
                                key = ""
                                status = "บันทึกคีย์แล้ว"
                            } catch (e: Exception) { status = e.message ?: "บันทึกคีย์ไม่สำเร็จ" }
                        }
                    }) { Text("บันทึกคีย์") }
                    TextButton(onClick = {
                        scope.launch {
                            try { settings = app.api.issueSydearKey(); status = "ออกคีย์อัตโนมัติแล้ว" }
                            catch (e: Exception) { status = e.message ?: "ออกคีย์ไม่สำเร็จ" }
                        }
                    }) { Text("ออกคีย์อัตโนมัติ") }
                    TextButton(onClick = {
                        scope.launch {
                            try { settings = app.api.saveSettingsPatch(JSONObject().put("clearSydearKey", true)); status = "ลบคีย์แล้ว" }
                            catch (e: Exception) { status = e.message ?: "ลบคีย์ไม่สำเร็จ" }
                        }
                    }) { Text("ลบคีย์") }
                }
                var budgetText by remember { mutableStateOf(budget.toString()) }
                OutlinedTextField(budgetText, { budgetText = it.filter { ch -> ch.isDigit() } }, label = { Text("เพดานงบต่องาน (tokens)") }, modifier = Modifier.fillMaxWidth())
                Text("ใส่ 0 เพื่อไม่จำกัด", color = TextMuted, fontSize = 12.sp)
                Button(onClick = { onBudget(budgetText.toIntOrNull() ?: 30000) }) { Text("บันทึกเพดานงบ") }
                Text("โมเดล", fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 8.dp))
                models.forEach { item ->
                    FilterChip(selected = item == model, onClick = { onModel(item) }, label = { Text(item) }, modifier = Modifier.padding(end = 6.dp, bottom = 6.dp))
                }
            }

        }

        SettingsGroup("ผู้ช่วยและความจำ", "ตัวตน ห้องสนทนา สกิล และความจำ", initiallyOpen = false) {
            SettingsCard("ตัวตนของผู้ช่วย", "ตั้งชื่อและสไตล์การตอบของผู้ช่วย AI") {
                var name by remember { mutableStateOf(identity.agentName) }
                var persona by remember { mutableStateOf(identity.agentPersona) }
                OutlinedTextField(name, { name = it }, label = { Text("ชื่อผู้ช่วย") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(persona, { persona = it }, label = { Text("บุคลิกหรือสไตล์การตอบ (ไม่บังคับ)") }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
                Text("ตัวตนของผู้ช่วยจะซิงค์กับเซิร์ฟเวอร์ และใช้ค่าเดียวกันได้จากทุกอุปกรณ์", color = TextMuted, fontSize = 12.sp)
                Button(onClick = { onIdentity(name, persona) }, modifier = Modifier.padding(top = 8.dp)) { Text("บันทึกตัวตนของผู้ช่วย") }
            }

            SettingsCard("ห้องสนทนา", "บันทึกและเปิดประวัติแชท") {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text("บันทึกประวัติการสนทนา", modifier = Modifier.weight(1f))
                    Switch(checked = app.store.persistHistory, onCheckedChange = { app.store.persistHistory = it })
                }
                Text("ประวัติการสนทนาจะถูกซิงค์กับเซิร์ฟเวอร์อัตโนมัติเมื่อเข้าสู่ระบบ", color = TextMuted, fontSize = 12.sp)
                Button(onClick = onNewSession) { Text("ห้องใหม่") }
                sessions.forEach { session ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(session.title, modifier = Modifier.weight(1f).clickable { onOpenSession(session.id) })
                        TextButton(onClick = { onDeleteSession(session.id) }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("สกิลของผู้ช่วย AI", "เปิดหรือปิดสกิลที่มาพร้อมกับระบบ") {
                SkillToggle("นาฬิกาโลก", "อ่านเวลาจากเครื่องตามเขตเวลาที่เลือก", app.store.skillClockEnabled) { app.store.skillClockEnabled = it }
                SkillToggle("ทักทายภาษาไทย", "ตอบทักทายภาษาไทยแบบเป็นกันเอง", app.store.skillHelloEnabled) { app.store.skillHelloEnabled = it }
            }

            SettingsCard("ความจำส่วนตัว", "ข้อมูลที่ผู้ช่วย AI จดจำเกี่ยวกับท่าน") {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text("เปิดการเรียนรู้อัตโนมัติ (Auto-learning)", modifier = Modifier.weight(1f))
                    Switch(checked = app.store.autoLearnMemory, onCheckedChange = { app.store.autoLearnMemory = it })
                }
                Text("ผู้ช่วย AI จะจดจำข้อมูลสำคัญ โดยไม่บันทึกข้อมูลลับหรือรหัสผ่าน", color = TextMuted, fontSize = 12.sp)
                var newMemory by remember { mutableStateOf("") }
                OutlinedTextField(newMemory, { newMemory = it }, label = { Text("เพิ่มความจำรายการใหม่") }, modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    scope.launch {
                        try {
                            app.api.createMemory(newMemory, source = "manual")
                            newMemory = ""
                            onMemories(app.api.listMemories())
                        } catch (e: Exception) { status = e.message ?: "บันทึกความจำไม่สำเร็จ" }
                    }
                }) { Text("เพิ่มความจำ") }
                memories.forEach { mem ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(mem.text)
                            Text(if (mem.enabled) "เปิดใช้งาน" else "ปิดใช้งาน", color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = {
                            scope.launch {
                                try {
                                    app.api.updateMemory(mem.id, enabled = !mem.enabled)
                                    onMemories(app.api.listMemories())
                                } catch (_: Exception) { }
                            }
                        }) { Text(if (mem.enabled) "ปิด" else "เปิด") }
                        TextButton(onClick = {
                            scope.launch {
                                try { app.api.deleteMemory(mem.id); onMemories(app.api.listMemories()) } catch (_: Exception) { }
                            }
                        }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("คลังทักษะ (Skills)", "บันทึกคำสั่งและขั้นตอนการทำงานที่ใช้ซ้ำได้") {
                var sName by remember { mutableStateOf("") }
                var sSlug by remember { mutableStateOf("") }
                var sDesc by remember { mutableStateOf("") }
                var sInst by remember { mutableStateOf("") }
                var editingSkill by remember { mutableStateOf<String?>(null) }
                OutlinedTextField(sName, { sName = it }, label = { Text("ชื่อทักษะ") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(sSlug, { sSlug = it }, label = { Text("รหัสเรียก เช่น daily-summary") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(sDesc, { sDesc = it }, label = { Text("คำอธิบายสั้น") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(sInst, { sInst = it }, label = { Text("คำสั่งและขั้นตอนการทำงาน") }, modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    scope.launch {
                        try {
                            val payload = JSONObject().put("name", sName).put("description", sDesc).put("instructions", sInst).put("enabled", true)
                            if (sSlug.isNotBlank()) payload.put("slug", sSlug)
                            if (editingSkill != null) app.api.updateSkill(editingSkill!!, payload) else app.api.createSkill(payload)
                            sName = ""; sSlug = ""; sDesc = ""; sInst = ""; editingSkill = null
                            skills = app.api.listSkills()
                        } catch (e: Exception) { status = e.message ?: "บันทึกทักษะไม่สำเร็จ" }
                    }
                }) { Text(if (editingSkill == null) "เพิ่มทักษะ" else "บันทึกการแก้ไข") }
                JsonList(skills) { item ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f).clickable {
                            editingSkill = item.optString("id")
                            sName = item.optString("name")
                            sSlug = item.optString("slug")
                            sDesc = item.optString("description")
                            sInst = item.optString("instructions")
                        }) {
                            Text(item.optString("name"))
                            Text("/" + item.optString("slug"), color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = {
                            scope.launch { try { app.api.deleteSkill(item.optString("id")); skills = app.api.listSkills() } catch (_: Exception) { } }
                        }) { Text("ลบ") }
                    }
                }
            }

        }

        SettingsGroup("เครื่องมือและการเชื่อมต่อ", "เครื่องทำงาน งานอัตโนมัติ คลังลับ และการเชื่อมบริการ", initiallyOpen = false) {
            SettingsCard("InstaBox Sandbox · เครื่องทำงาน", "ทางเลือกเสริม สำหรับให้ผู้ช่วย AI ใช้งานเครื่องทำงานเสมือน") {
                Text("ค่าเริ่มต้นระบบจะไม่เชื่อมต่อเครื่อง คีย์ InstaBox ถูกจัดเก็บบนเซิร์ฟเวอร์และไม่แสดงกลับมาแบบเต็ม", color = TextMuted, fontSize = 12.sp)
                var provider by remember { mutableStateOf(settings?.computeProvider ?: "none") }
                var ibk by remember { mutableStateOf("") }
                var machineId by remember { mutableStateOf(settings?.instaboxMachineId.orEmpty()) }
                var machineName by remember { mutableStateOf(settings?.instaboxMachineName.orEmpty()) }
                Row {
                    FilterChip(selected = provider == "none", onClick = { provider = "none" }, label = { Text("ไม่เชื่อมต่อเครื่อง") })
                    FilterChip(selected = provider == "instabox", onClick = { provider = "instabox" }, label = { Text("InstaBox") }, modifier = Modifier.padding(start = 8.dp))
                }
                OutlinedTextField(ibk, { ibk = it }, label = { Text("คีย์ InstaBox ibk_...") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(machineId, { machineId = it }, label = { Text("รหัสเครื่อง m_...") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(machineName, { machineName = it }, label = { Text("ชื่อเครื่อง") }, modifier = Modifier.fillMaxWidth())
                if (settings?.hasInstaboxKey == true) Text("มีคีย์เครื่องแล้ว ${settings?.instaboxKeyMask}", color = TextMuted, fontSize = 12.sp)
                Row {
                    Button(onClick = {
                        scope.launch {
                            try {
                                val body = JSONObject().put("computeProvider", provider).put("instaboxMachineId", machineId).put("instaboxMachineName", machineName)
                                if (ibk.isNotBlank()) body.put("instaboxApiKey", ibk)
                                settings = app.api.saveSettingsPatch(body)
                                ibk = ""
                                status = "บันทึกเครื่องแล้ว"
                            } catch (e: Exception) { status = e.message ?: "บันทึกเครื่องไม่สำเร็จ" }
                        }
                    }) { Text("บันทึกเครื่อง") }
                    TextButton(onClick = {
                        scope.launch {
                            try { computeState = app.api.compute("status").toString() }
                            catch (e: Exception) { computeState = e.message ?: "ตรวจสอบสถานะไม่สำเร็จ" }
                        }
                    }) { Text("ตรวจสอบสถานะ") }
                    TextButton(onClick = {
                        scope.launch {
                            try { settings = app.api.saveSettingsPatch(JSONObject().put("clearInstaboxKey", true).put("computeProvider", "none")) }
                            catch (e: Exception) { status = e.message ?: "ลบคีย์เครื่องไม่สำเร็จ" }
                        }
                    }) { Text("ลบคีย์เครื่อง") }
                    TextButton(onClick = {
                        scope.launch {
                            try { computeState = app.api.compute("pause").toString() }
                            catch (e: Exception) { computeState = e.message ?: "พักเครื่องไม่สำเร็จ" }
                        }
                    }) { Text("พักการทำงาน") }
                }
                Text(computeState, color = TextMuted, fontSize = 12.sp)
                val always = app.store.allowAlways
                Text(if (always.isEmpty()) "ยังไม่มีสิทธิ์ที่อนุญาตไว้ตลอดไป" else "อนุญาตตลอดไป ${always.size} รายการ", color = TextMuted, fontSize = 12.sp)
                TextButton(onClick = { app.store.allowAlways = emptySet(); status = "รีเซ็ตสิทธิ์การอนุญาตอัตโนมัติแล้ว" }) { Text("รีเซ็ตสิทธิ์การอนุญาตอัตโนมัติ") }
            }

            SettingsCard("งานตั้งเวลา (Routines)", "ให้ผู้ช่วย AI ทำงานอัตโนมัติตามตารางเวลา") {
                var rName by remember { mutableStateOf("") }
                var rPrompt by remember { mutableStateOf("") }
                var rType by remember { mutableStateOf("daily") }
                var rValue by remember { mutableStateOf("08:00") }
                var rDeliver by remember { mutableStateOf("chat") }
                OutlinedTextField(rName, { rName = it }, label = { Text("ชื่องาน เช่น สรุปข่าวประจำเช้า") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(rPrompt, { rPrompt = it }, label = { Text("คำสั่งที่ให้ทำ") }, modifier = Modifier.fillMaxWidth())
                Row {
                    listOf("interval" to "ช่วงเวลา", "daily" to "รายวัน", "weekly" to "รายสัปดาห์", "cron" to "Cron").forEach { (id, label) ->
                        FilterChip(selected = rType == id, onClick = { rType = id }, label = { Text(label) }, modifier = Modifier.padding(end = 6.dp))
                    }
                }
                OutlinedTextField(rValue, { rValue = it }, label = { Text("ค่าเวลา เช่น 15m, 08:00, mon@09:00") }, modifier = Modifier.fillMaxWidth())
                Row {
                    listOf("chat" to "แชท", "telegram" to "Telegram", "both" to "ทั้งสอง").forEach { (id, label) ->
                        FilterChip(selected = rDeliver == id, onClick = { rDeliver = id }, label = { Text(label) }, modifier = Modifier.padding(end = 6.dp))
                    }
                }
                Button(onClick = {
                    scope.launch {
                        try {
                            app.api.createRoutine(JSONObject().put("name", rName).put("prompt", rPrompt).put("schedule_type", rType).put("schedule_value", rValue).put("deliver_to", rDeliver).put("timezone", "Asia/Bangkok").put("enabled", true))
                            rName = ""; rPrompt = ""
                            routines = app.api.listRoutines()
                        } catch (e: Exception) { status = e.message ?: "สร้างงานตั้งเวลาไม่สำเร็จ" }
                    }
                }) { Text("เพิ่มงานตั้งเวลา") }
                JsonList(routines) { item ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(item.optString("name"))
                            Text("${item.optString("schedule_type")} ${item.optString("schedule_value")}", color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = {
                            scope.launch {
                                try {
                                    app.api.updateRoutine(item.optString("id"), JSONObject().put("enabled", !item.optBoolean("enabled", true)))
                                    routines = app.api.listRoutines()
                                } catch (_: Exception) { }
                            }
                        }) { Text(if (item.optBoolean("enabled", true)) "ปิด" else "เปิด") }
                        TextButton(onClick = {
                            scope.launch { try { app.api.deleteRoutine(item.optString("id")); routines = app.api.listRoutines() } catch (_: Exception) { } }
                        }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("ห้องนิรภัย (Vault)", "จัดเก็บข้อมูลลับแบบเข้ารหัสอย่างปลอดภัย") {
                Text("ระบบจะไม่แสดงค่าข้อมูลลับหลังบันทึก และจะไม่ส่งข้อมูลลับให้โมเดล", color = TextMuted, fontSize = 12.sp)
                var kind by remember { mutableStateOf("secret") }
                var label by remember { mutableStateOf("") }
                var secret by remember { mutableStateOf("") }
                var username by remember { mutableStateOf("") }
                var extra by remember { mutableStateOf("") }
                Row {
                    listOf("secret" to "คีย์ลับ", "login" to "เข้าสู่ระบบ", "contact" to "ติดต่อ", "note" to "บันทึก").forEach { (id, name) ->
                        FilterChip(selected = kind == id, onClick = { kind = id }, label = { Text(name) }, modifier = Modifier.padding(end = 6.dp))
                    }
                }
                OutlinedTextField(label, { label = it }, label = { Text("ชื่อรายการ") }, modifier = Modifier.fillMaxWidth())
                when (kind) {
                    "login" -> {
                        OutlinedTextField(username, { username = it }, label = { Text("ชื่อผู้ใช้") }, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(secret, { secret = it }, label = { Text("รหัสผ่าน") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(extra, { extra = it }, label = { Text("เว็บไซต์") }, modifier = Modifier.fillMaxWidth())
                    }
                    "contact" -> {
                        OutlinedTextField(username, { username = it }, label = { Text("ชื่อผู้ติดต่อ") }, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(extra, { extra = it }, label = { Text("อีเมลหรือเบอร์โทร") }, modifier = Modifier.fillMaxWidth())
                    }
                    "note" -> OutlinedTextField(secret, { secret = it }, label = { Text("ข้อความบันทึกส่วนตัว") }, modifier = Modifier.fillMaxWidth())
                    else -> {
                        OutlinedTextField(secret, { secret = it }, label = { Text("ค่าข้อมูลลับ") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(extra, { extra = it }, label = { Text("ชื่อบริการ (ไม่บังคับ)") }, modifier = Modifier.fillMaxWidth())
                    }
                }
                Button(onClick = {
                    scope.launch {
                        try {
                            val payload = JSONObject()
                            when (kind) {
                                "login" -> payload.put("username", username).put("password", secret).put("url", extra)
                                "contact" -> payload.put("name", username).put("email", extra)
                                "note" -> payload.put("text", secret)
                                else -> payload.put("value", secret).put("service", extra)
                            }
                            app.api.createVault(kind, label, payload)
                            label = ""; secret = ""; username = ""; extra = ""
                            vault = app.api.listVault()
                        } catch (e: Exception) { status = e.message ?: "บันทึกห้องนิรภัยไม่สำเร็จ" }
                    }
                }) { Text("บันทึกลงห้องนิรภัย") }
                vault.forEach { item ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(item.label)
                            Text("${item.kind} · ${item.hint.ifBlank { "••••" }}", color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = {
                            scope.launch { try { app.api.deleteVault(item.id); vault = app.api.listVault() } catch (_: Exception) { } }
                        }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("งานเบื้องหลัง (Background Tasks)", "สั่งงานที่ใช้เวลานานให้ผู้ช่วย AI ทำเบื้องหลัง") {
                var jobTitle by remember { mutableStateOf("") }
                var jobPrompt by remember { mutableStateOf("") }
                OutlinedTextField(jobTitle, { jobTitle = it }, label = { Text("ชื่องาน") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(jobPrompt, { jobPrompt = it }, label = { Text("คำสั่งงานเบื้องหลัง") }, modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    scope.launch {
                        try {
                            app.api.createJob(JSONObject().put("title", jobTitle.ifBlank { "งานเบื้องหลัง" }).put("prompt", jobPrompt))
                            jobTitle = ""; jobPrompt = ""
                            jobs = app.api.listJobs()
                        } catch (e: Exception) { status = e.message ?: "ส่งงานเบื้องหลังไม่สำเร็จ" }
                    }
                }) { Text("ส่งทำงานเบื้องหลัง") }
                JsonList(jobs) { item ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(item.optString("title"))
                            Text(item.optString("status"), color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = { scope.launch { try { app.api.cancelJob(item.optString("id")); jobs = app.api.listJobs() } catch (_: Exception) { } } }) { Text("ยกเลิก") }
                        TextButton(onClick = { scope.launch { try { app.api.deleteJob(item.optString("id")); jobs = app.api.listJobs() } catch (_: Exception) { } } }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("ศูนย์เชื่อมต่อบริการ (Connectors)", "เชื่อม GitHub, Slack, Discord หรือ Webhook") {
                var cType by remember { mutableStateOf("github") }
                var cName by remember { mutableStateOf("") }
                var cSecret by remember { mutableStateOf("") }
                var cRepo by remember { mutableStateOf("") }
                Row {
                    listOf("github", "slack_webhook", "discord_webhook", "webhook").forEach { type ->
                        FilterChip(selected = cType == type, onClick = { cType = type }, label = { Text(type) }, modifier = Modifier.padding(end = 4.dp, bottom = 4.dp))
                    }
                }
                OutlinedTextField(cName, { cName = it }, label = { Text("ชื่อตัวเชื่อมต่อ") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(cSecret, { cSecret = it }, label = { Text("โทเคน หรือ Webhook URL") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(cRepo, { cRepo = it }, label = { Text("Repository เริ่มต้น") }, modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    scope.launch {
                        try {
                            app.api.createConnector(JSONObject().put("type", cType).put("name", cName).put("secret", cSecret).put("config", JSONObject().put("repo", cRepo)))
                            cName = ""; cSecret = ""; cRepo = ""
                            connectors = app.api.listConnectors()
                        } catch (e: Exception) { status = e.message ?: "บันทึกตัวเชื่อมต่อไม่สำเร็จ" }
                    }
                }) { Text("เพิ่มตัวเชื่อมต่อ") }
                JsonList(connectors) { item ->
                    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(item.optString("name"))
                            Text("${item.optString("type")} · ${item.optString("hint")}", color = TextMuted, fontSize = 12.sp)
                        }
                        TextButton(onClick = { scope.launch { try { app.api.deleteConnector(item.optString("id")); connectors = app.api.listConnectors() } catch (_: Exception) { } } }) { Text("ลบ") }
                    }
                }
            }

            SettingsCard("ฉบับร่างรอการยืนยัน (Draft Cards)", "ตรวจสอบก่อนส่ง ระบบจะส่งจริงเมื่อท่านกดยืนยันเท่านั้น") {
                JsonList(drafts) { item ->
                    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                        Text(item.optString("title").ifBlank { item.optString("connectorName") }, fontWeight = FontWeight.Bold)
                        Text(item.optString("body").take(240), color = TextMuted, fontSize = 12.sp)
                        Text(item.optString("status"), color = TextMuted, fontSize = 12.sp)
                        if (item.optString("status") == "pending") {
                            Row {
                                Button(onClick = { scope.launch { try { app.api.sendDraft(item.optString("id")); drafts = app.api.listDrafts() } catch (e: Exception) { status = e.message ?: "ส่งไม่สำเร็จ" } } }) { Text("ยืนยันส่งจริง") }
                                TextButton(onClick = { scope.launch { try { app.api.discardDraft(item.optString("id")); drafts = app.api.listDrafts() } catch (_: Exception) { } } }) { Text("ทิ้งฉบับร่าง") }
                            }
                        }
                    }
                }
                if (drafts.length() == 0) Text("ยังไม่มีฉบับร่าง", color = TextMuted)
            }

            SettingsCard("Telegram Bot", "สนทนากับผู้ช่วย AI ผ่านบอทส่วนตัว") {
                var token by remember { mutableStateOf("") }
                var owner by remember { mutableStateOf(settings?.telegramOwnerId.orEmpty()) }
                var enabled by remember { mutableStateOf(settings?.telegramEnabled == true) }
                if (settings?.hasTelegramToken == true) Text("มีโทเคนแล้ว ${settings?.telegramTokenMask}", color = TextMuted, fontSize = 12.sp)
                OutlinedTextField(token, { token = it }, label = { Text("โทเคนบอทจาก @BotFather") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(owner, { owner = it }, label = { Text("รหัสผู้ใช้ Telegram ของท่าน") }, modifier = Modifier.fillMaxWidth())
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("เปิดบอท Telegram", modifier = Modifier.weight(1f))
                    Switch(checked = enabled, onCheckedChange = { enabled = it })
                }
                Text("สถานะ: ${settings?.telegramState?.ifBlank { "หยุดอยู่" } ?: "หยุดอยู่"}", color = TextMuted, fontSize = 12.sp)
                Row {
                    Button(onClick = {
                        scope.launch {
                            try {
                                val body = JSONObject().put("telegramOwnerId", owner).put("telegramEnabled", enabled)
                                if (token.isNotBlank()) body.put("telegramBotToken", token)
                                settings = app.api.saveSettingsPatch(body)
                                token = ""
                            } catch (e: Exception) { status = e.message ?: "บันทึก Telegram ไม่สำเร็จ" }
                        }
                    }) { Text("บันทึก Telegram") }
                    TextButton(onClick = {
                        scope.launch { try { settings = app.api.saveSettingsPatch(JSONObject().put("clearTelegramToken", true).put("telegramEnabled", false)) } catch (_: Exception) { } }
                    }) { Text("ลบโทเคนบอท") }
                }
            }

            SettingsCard("ไฟล์ของฉันและตัวอย่างเว็บ", "ไฟล์หมดอายุใน 1 ชม. · ตัวอย่างเว็บ 3 วัน") {
                Text("ไฟล์จะถูกลบอัตโนมัติภายใน 1 ชั่วโมง กรุณาดาวน์โหลดเก็บไว้", color = TextMuted, fontSize = 12.sp)
                files.forEach { file ->
                    Text("${file.name} · ${TtlFormat.remaining(file.expiresAt)}", modifier = Modifier.padding(vertical = 4.dp))
                }
                if (files.isEmpty()) Text("ยังไม่มีไฟล์ที่บันทึกไว้", color = TextMuted)
                Text("ตัวอย่างเว็บ (Artifact)", fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 8.dp))
                artifacts.forEach { item ->
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(item.title)
                            Text(item.url, color = AccentSoft, fontSize = 12.sp)
                        }
                        TextButton(onClick = { scope.launch { try { app.api.deleteArtifact(item.id); artifacts = app.api.listArtifactItems() } catch (_: Exception) { } } }) { Text("ลบ") }
                    }
                }
                if (artifacts.isEmpty()) Text("ยังไม่มีตัวอย่างเว็บ", color = TextMuted)
            }

            SettingsCard("การแจ้งเตือน", "แจ้งเตือนเมื่อมีงานตั้งเวลาหรืองานเบื้องหลังเสร็จสิ้น") {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text("เปิดรับการแจ้งเตือนในแอป", modifier = Modifier.weight(1f))
                    Switch(checked = notificationsEnabled, onCheckedChange = onNotifications)
                }
            }

            SettingsCard("สิทธิ์การเข้าถึงอุปกรณ์", "ตำแหน่ง ปฏิทิน การแจ้งเตือน และโฟลเดอร์ในเครื่อง") {
                DevicePermissionsSection(app = app, bridge = deviceBridge, onPickFolder = onPickFolder)
            }

            SettingsCard("เครื่องมือภายนอก · MCP", "เชื่อมเซิร์ฟเวอร์เครื่องมือที่ไว้ใจได้") {
                var mcpName by remember { mutableStateOf("") }
                var mcpUrl by remember { mutableStateOf("") }
                var mcpToken by remember { mutableStateOf("") }
                var mcpStatus by remember { mutableStateOf("") }
                val servers = remember { mutableStateOf(JSONArray(app.store.mcpServersJson)) }
                OutlinedTextField(mcpName, { mcpName = it }, label = { Text("ชื่อ เช่น weather") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(mcpUrl, { mcpUrl = it }, label = { Text("https://example.org/mcp") }, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(mcpToken, { mcpToken = it }, label = { Text("โทเคน MCP (ถ้ามี)") }, visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                Button(onClick = {
                    scope.launch {
                        try {
                            val tools = probeMcp(mcpUrl, mcpToken)
                            val next = JSONArray(app.store.mcpServersJson)
                            next.put(JSONObject().put("name", mcpName).put("url", mcpUrl).put("tools", tools))
                            app.store.mcpServersJson = next.toString()
                            servers.value = next
                            mcpStatus = "เชื่อมต่อแล้ว พบ ${tools.length()} เครื่องมือ"
                            mcpName = ""; mcpUrl = ""; mcpToken = ""
                        } catch (e: Exception) {
                            mcpStatus = e.message ?: "เชื่อมต่อ MCP ไม่สำเร็จ"
                        }
                    }
                }) { Text("เชื่อมต่อ") }
                Text(mcpStatus, color = TextMuted, fontSize = 12.sp)
                JsonList(servers.value) { item ->
                    Text("${item.optString("name")} · ${item.optString("url")}", modifier = Modifier.padding(vertical = 4.dp))
                }
            }

            SettingsCard("ขั้นสูง · ปลายทางเซิร์ฟเวอร์", "ใช้เมื่อต้องการเชื่อมต่อ Core คนละที่อยู่") {
                var url by remember { mutableStateOf(baseUrl) }
                OutlinedTextField(url, { url = it }, label = { Text("ที่อยู่เซิร์ฟเวอร์") }, modifier = Modifier.fillMaxWidth())
                Button(onClick = { onBaseUrl(url) }) { Text("บันทึกที่อยู่เซิร์ฟเวอร์") }
            }

        }

        SettingsGroup("แอปและอัปเดต", "เวอร์ชัน ${BuildConfig.VERSION_NAME} · ตรวจอัปเดตและธีม", initiallyOpen = false) {
            SettingsCard("เกี่ยวกับแอป · อัปเดต", "เวอร์ชัน ${BuildConfig.VERSION_NAME} (รุ่น ${BuildConfig.VERSION_CODE})", initiallyOpen = false) {
            val context = androidx.compose.ui.platform.LocalContext.current
            var update by remember { mutableStateOf<UpdateInfo?>(null) }
            var updateStatus by remember { mutableStateOf("") }
            var busy by remember { mutableStateOf(false) }
            Text("SYDEAR Agent เวอร์ชัน ${BuildConfig.VERSION_NAME} · รหัสเวอร์ชัน ${BuildConfig.VERSION_CODE}")
            if (updateStatus.isNotBlank()) Text(updateStatus, color = TextMuted, fontSize = 13.sp)
            val found = update
            if (found != null && found.isNewer) {
                Text("มีเวอร์ชันใหม่ ${found.versionName} (รุ่น ${found.versionCode})", fontWeight = FontWeight.Bold)
                if (found.notes.isNotBlank()) Text(found.notes, color = TextMuted, fontSize = 13.sp)
                Button(enabled = !busy, onClick = {
                    if (!AppUpdater.canInstall(context)) {
                        updateStatus = "กรุณาอนุญาตให้แอปนี้ติดตั้งแอปอื่นก่อน แล้วกลับมากดอีกครั้ง"
                        AppUpdater.openInstallPermissionSettings(context)
                    } else {
                        busy = true
                        scope.launch {
                            try {
                                val apk = AppUpdater.download(context, found) { pct ->
                                    updateStatus = "กำลังดาวน์โหลด… $pct%"
                                }
                                updateStatus = "ดาวน์โหลดเสร็จ กำลังเปิดตัวติดตั้ง กดยืนยันติดตั้งได้เลย"
                                AppUpdater.launchInstaller(context, apk)
                            } catch (e: Exception) {
                                updateStatus = e.message ?: "อัปเดตไม่สำเร็จ"
                            } finally { busy = false }
                        }
                    }
                }) { Text(if (busy) "กำลังดาวน์โหลด…" else "ดาวน์โหลดและติดตั้งอัปเดต") }
            }
            Button(enabled = !busy, onClick = {
                busy = true
                updateStatus = "กำลังตรวจหาอัปเดต…"
                scope.launch {
                    try {
                        val info = AppUpdater.check(baseUrl)
                        update = info
                        updateStatus = if (info.isNewer) "พบเวอร์ชันใหม่" else "ท่านใช้เวอร์ชันล่าสุดแล้ว"
                    } catch (e: Exception) {
                        updateStatus = e.message ?: "ตรวจหาอัปเดตไม่สำเร็จ"
                    } finally { busy = false }
                }
            }) { Text("ตรวจหาอัปเดต") }
        }


            SettingsCard("ธีมการแสดงผล", "ธีมสว่าง ธีมมืด หรือตามระบบ", initiallyOpen = false) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = themeMode == "light", onClick = { onThemeMode("light") }, label = { Text("ธีมสว่าง") })
                    FilterChip(selected = themeMode == "dark", onClick = { onThemeMode("dark") }, label = { Text("ธีมมืด") })
                    FilterChip(selected = themeMode == "system", onClick = { onThemeMode("system") }, label = { Text("ตามระบบ") })
                }
            }
        }

        if (status.isNotBlank()) Text(status, color = AccentSoft, modifier = Modifier.padding(top = 8.dp))
        Spacer(Modifier.height(24.dp))
    }
}


@Composable
private fun SettingsGroup(title: String, subtitle: String, initiallyOpen: Boolean = false, content: @Composable () -> Unit) {
    var open by remember { mutableStateOf(initiallyOpen) }
    Column(Modifier.fillMaxWidth().padding(bottom = 14.dp)) {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(SurfaceDark)
                .clickable { open = !open }.padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(title, fontWeight = FontWeight.Bold, fontSize = 17.sp, color = AccentSoft)
                Text(subtitle, color = TextMuted, fontSize = 12.sp)
            }
            Icon(if (open) Icons.Default.ExpandLess else Icons.Default.ExpandMore, contentDescription = null, tint = TextMuted)
        }
        AnimatedVisibility(open) {
            Column(Modifier.padding(top = 10.dp, start = 4.dp, end = 4.dp)) { content() }
        }
    }
}

@Composable
private fun SettingsCard(title: String, subtitle: String, initiallyOpen: Boolean = false, content: @Composable () -> Unit) {
    var open by remember { mutableStateOf(initiallyOpen) }
    Column(
        Modifier.fillMaxWidth().padding(bottom = 10.dp).clip(RoundedCornerShape(18.dp)).background(SurfaceDark).padding(14.dp),
    ) {
        Row(Modifier.fillMaxWidth().clickable { open = !open }, verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, fontWeight = FontWeight.Bold)
                Text(subtitle, color = TextMuted, fontSize = 12.sp)
            }
            Icon(if (open) Icons.Default.ExpandLess else Icons.Default.ExpandMore, contentDescription = null, tint = TextMuted)
        }
        AnimatedVisibility(open) {
            Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() }
        }
    }
}

@Composable
private fun SkillToggle(title: String, detail: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    var on by remember { mutableStateOf(checked) }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title)
            Text(detail, color = TextMuted, fontSize = 12.sp)
        }
        Switch(checked = on, onCheckedChange = { on = it; onChange(it) })
    }
}

@Composable
private fun JsonList(arr: JSONArray, block: @Composable (JSONObject) -> Unit) {
    for (i in 0 until arr.length()) {
        val item = arr.optJSONObject(i) ?: continue
        block(item)
    }
}

private suspend fun probeMcp(url: String, token: String): JSONArray = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
    val client = okhttp3.OkHttpClient()
    fun rpc(method: String, params: JSONObject, id: Int): JSONObject {
        val payload = JSONObject().put("jsonrpc", "2.0").put("id", id).put("method", method).put("params", params)
        val media = "application/json; charset=utf-8".toMediaType()
        val builder = okhttp3.Request.Builder().url(url).post(payload.toString().toRequestBody(media))
        builder.header("Content-Type", "application/json")
        builder.header("Accept", "application/json, text/event-stream")
        if (token.isNotBlank()) builder.header("Authorization", "Bearer $token")
        client.newCall(builder.build()).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) throw IllegalStateException("เชื่อมต่อ MCP ไม่สำเร็จ")
            val jsonText = text.lineSequence().firstOrNull { it.trim().startsWith("{") } ?: text
            return JSONObject(jsonText)
        }
    }
    rpc("initialize", JSONObject().put("protocolVersion", "2024-11-05").put("capabilities", JSONObject()).put("clientInfo", JSONObject().put("name", "sydear-android").put("version", "0.2.0")), 1)
    val listed = rpc("tools/list", JSONObject(), 2)
    listed.optJSONObject("result")?.optJSONArray("tools") ?: JSONArray()
}
