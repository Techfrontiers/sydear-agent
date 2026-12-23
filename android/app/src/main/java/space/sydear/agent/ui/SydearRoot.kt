package space.sydear.agent.ui

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import java.io.File
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import space.sydear.agent.R
import space.sydear.agent.SydearApp
import space.sydear.agent.agent.AgentEngine
import space.sydear.agent.agent.CreditErrors
import space.sydear.agent.agent.Pkce
import space.sydear.agent.agent.TtlFormat
import space.sydear.agent.agent.TurnUsage
import space.sydear.agent.data.ApiException
import space.sydear.agent.data.ChatMessage
import space.sydear.agent.data.ChatSession
import space.sydear.agent.data.FileItem
import space.sydear.agent.data.IdentityInfo
import space.sydear.agent.data.MemoryItem
import space.sydear.agent.data.NotificationItem
import space.sydear.agent.device.AndroidDeviceBridge
import space.sydear.agent.device.DeviceCapability
import space.sydear.agent.update.AppUpdater
import space.sydear.agent.update.UpdateInfo
import java.util.UUID

private enum class Pane { Chat, Settings, Files, Notifications }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SydearRoot(
    app: SydearApp,
    initialIntent: Intent?,
    themeMode: String = "system",
    onThemeMode: (String) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var signedIn by remember { mutableStateOf(!app.store.accessToken.isNullOrBlank()) }
    var bootError by remember { mutableStateOf<String?>(null) }
    var displayName by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var credit by remember { mutableStateOf<Double?>(null) }

    LaunchedEffect(initialIntent?.data) {
        val data = initialIntent?.data ?: return@LaunchedEffect
        if (data.scheme == "sydearagent" && data.host == "auth") {
            val err = data.getQueryParameter("error")
            if (!err.isNullOrBlank()) {
                bootError = "การเข้าสู่ระบบถูกยกเลิก"
                return@LaunchedEffect
            }
            val code = data.getQueryParameter("code")
            val state = data.getQueryParameter("state")
            val expected = app.store.pendingState
            val verifier = app.store.pendingVerifier
            if (code.isNullOrBlank() || verifier.isNullOrBlank() || state != expected) {
                bootError = "การยืนยันตัวตนไม่สมบูรณ์ กรุณาลองใหม่อีกครั้ง"
                return@LaunchedEffect
            }
            try {
                val token = app.api.exchangeToken(code, verifier)
                app.store.accessToken = token
                app.store.pendingVerifier = null
                app.store.pendingState = null
                signedIn = true
            } catch (e: Exception) {
                bootError = e.message ?: "แลกโทเคนไม่สำเร็จ"
            }
        }
    }

    LaunchedEffect(signedIn) {
        if (!signedIn) return@LaunchedEffect
        try {
            val me = app.api.me()
            displayName = me.displayName.ifBlank { me.email.ifBlank { "สมาชิก SYDEAR" } }
            email = me.email
            credit = me.creditBalance
        } catch (e: ApiException) {
            if (e.status == 401) {
                app.store.clearSession()
                signedIn = false
            } else bootError = e.message
        } catch (e: Exception) {
            bootError = e.message
        }
    }

    // Automatic update check on app start (non-blocking, dismissible).
    var availableUpdate by remember { mutableStateOf<UpdateInfo?>(null) }
    var updateBusy by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        try {
            val info = AppUpdater.check(app.store.baseUrl)
            if (info.isNewer) availableUpdate = info
        } catch (_: Exception) { /* offline or no update feed: stay silent */ }
    }
    availableUpdate?.let { info ->
        AlertDialog(
            onDismissRequest = { if (!updateBusy) availableUpdate = null },
            title = { Text("มีอัปเดตเวอร์ชัน ${info.versionName}") },
            text = {
                Text(
                    (if (info.notes.isNotBlank()) info.notes + "\n\n" else "") +
                        "กดดาวน์โหลดแล้วระบบจะเปิดหน้าติดตั้งให้ กดยืนยันอีกครั้งเดียว",
                )
            },
            confirmButton = {
                Button(enabled = !updateBusy, onClick = {
                    if (!AppUpdater.canInstall(context)) {
                        AppUpdater.openInstallPermissionSettings(context)
                    } else {
                        updateBusy = true
                        scope.launch {
                            try {
                                val apk = AppUpdater.download(context, info)
                                AppUpdater.launchInstaller(context, apk)
                                availableUpdate = null
                            } catch (_: Exception) {
                                availableUpdate = null
                            } finally { updateBusy = false }
                        }
                    }
                }) { Text(if (updateBusy) "กำลังดาวน์โหลด…" else "อัปเดตเลย") }
            },
            dismissButton = {
                TextButton(enabled = !updateBusy, onClick = { availableUpdate = null }) { Text("ไว้ก่อน") }
            },
        )
    }

    var onboardingDone by remember { mutableStateOf(app.store.permissionOnboardingDone) }
    if (!onboardingDone) {
        PermissionOnboarding(app = app, onDone = { onboardingDone = true })
        return
    }

    if (!signedIn) {
        LoginScreen(
            error = bootError,
            baseUrl = app.store.baseUrl,
            onBaseUrl = { app.store.baseUrl = it },
            onLogin = {
                val verifier = Pkce.newVerifier()
                val state = Pkce.newState()
                app.store.pendingVerifier = verifier
                app.store.pendingState = state
                val challenge = Pkce.challengeS256(verifier)
                val url = app.store.baseUrl.trimEnd('/') +
                    "/mobile/authorize?client_id=sydear-android" +
                    "&redirect_uri=" + Uri.encode("sydearagent://auth/callback") +
                    "&state=" + Uri.encode(state) +
                    "&code_challenge=" + Uri.encode(challenge) +
                    "&code_challenge_method=S256&response_type=code"
                CustomTabsIntent.Builder().build().launchUrl(context, Uri.parse(url))
            },
            onSignup = { openExternalUrl(context, "https://sydear.space/console/") },
        )
        return
    }

    ChatShell(
        app = app,
        displayName = displayName,
        email = email,
        credit = credit,
        themeMode = themeMode,
        onThemeMode = onThemeMode,
        onSignedOut = {
            scope.launch { app.api.revoke() }
            app.store.clearSession()
            signedIn = false
        },
    )
}

@Composable
private fun LoginScreen(
    error: String?,
    baseUrl: String,
    onBaseUrl: (String) -> Unit,
    onLogin: () -> Unit,
    onSignup: () -> Unit,
) {
    var advanced by remember { mutableStateOf(false) }
    var draftUrl by remember { mutableStateOf(baseUrl) }
    Column(
        Modifier
            .fillMaxSize()
            .background(Obsidian)
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Spacer(Modifier.height(24.dp))
        Image(
            painter = painterResource(R.drawable.sydear_logo),
            contentDescription = "โลโก้ SYDEAR Agent",
            modifier = Modifier.size(88.dp).clip(RoundedCornerShape(20.dp)),
        )
        Spacer(Modifier.height(16.dp))
        Image(
            painter = painterResource(R.drawable.sydear_welcome_banner),
            contentDescription = "ภาพต้อนรับ SYDEAR Agent",
            modifier = Modifier.fillMaxWidth().height(180.dp).clip(RoundedCornerShape(16.dp)),
            contentScale = ContentScale.Crop,
        )
        Spacer(Modifier.height(20.dp))
        Text("SYDEAR Agent", fontSize = 26.sp, fontWeight = FontWeight.Bold, color = TextPrimary)
        Text("ผู้ช่วย AI ส่วนตัวของท่าน ใช้งานด้วยเครดิต SYDEAR Gateway", color = TextMuted, modifier = Modifier.padding(top = 6.dp))
        Spacer(Modifier.height(20.dp))
        Text("กรุณาเข้าสู่ระบบด้วยบัญชี SYDEAR เพื่อตั้งค่าและเริ่มสนทนากับผู้ช่วย AI", color = TextPrimary)
        Spacer(Modifier.height(16.dp))
        Button(onClick = onLogin, modifier = Modifier.fillMaxWidth()) { Text("เข้าสู่ระบบด้วย SYDEAR") }
        Spacer(Modifier.height(8.dp))
        Text(
            "ยังไม่มีบัญชี SYDEAR? สมัครสมาชิกหรือเข้าสู่ระบบที่ SYDEAR Console",
            color = AccentSoft,
            textDecoration = TextDecoration.Underline,
            modifier = Modifier.clickable(onClick = onSignup).padding(8.dp),
        )
        if (!error.isNullOrBlank()) {
            Text(error, color = Danger, modifier = Modifier.padding(top = 12.dp))
        }
        TextButton(onClick = { advanced = !advanced }) { Text("ตั้งค่าขั้นสูง") }
        if (advanced) {
            OutlinedTextField(
                value = draftUrl,
                onValueChange = { draftUrl = it },
                label = { Text("ที่อยู่เซิร์ฟเวอร์") },
                modifier = Modifier.fillMaxWidth(),
            )
            Button(onClick = { onBaseUrl(draftUrl) }, modifier = Modifier.padding(top = 8.dp)) {
                Text("บันทึกที่อยู่เซิร์ฟเวอร์")
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatShell(
    app: SydearApp,
    displayName: String,
    email: String,
    credit: Double?,
    themeMode: String,
    onThemeMode: (String) -> Unit,
    onSignedOut: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    var permissionWaiter by remember { mutableStateOf<kotlinx.coroutines.CompletableDeferred<Boolean>?>(null) }
    var pendingCapability by remember { mutableStateOf<DeviceCapability?>(null) }
    val runtimePermissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val granted = if (pendingCapability == DeviceCapability.LOCATION) result.values.any { it }
        else result.isNotEmpty() && result.values.all { it }
        permissionWaiter?.complete(granted)
        permissionWaiter = null
        pendingCapability = null
    }
    val folderLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            try {
                context.contentResolver.takePersistableUriPermission(uri, flags)
            } catch (_: Exception) { }
            app.store.deviceFolderUri = uri.toString()
            permissionWaiter?.complete(true)
        } else {
            permissionWaiter?.complete(false)
        }
        permissionWaiter = null
        pendingCapability = null
    }
    var pendingImageDataUrl by remember { mutableStateOf<String?>(null) }
    val cameraLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.TakePicturePreview(),
    ) { bitmap ->
        if (bitmap != null) {
            pendingImageDataUrl = bitmapToDataUrl(bitmap)
        }
    }
    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) cameraLauncher.launch(null)
    }
    val deviceBridge = remember {
        AndroidDeviceBridge(context.applicationContext, app.store, app.api) { capability ->
            if (capability == DeviceCapability.NOTIFICATION_LISTENER) {
                context.startActivity(Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                false
            } else {
                val deferred = kotlinx.coroutines.CompletableDeferred<Boolean>()
                permissionWaiter = deferred
                pendingCapability = capability
                when (capability) {
                    DeviceCapability.LOCATION -> runtimePermissionLauncher.launch(
                        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                    )
                    DeviceCapability.CALENDAR_READ -> runtimePermissionLauncher.launch(arrayOf(Manifest.permission.READ_CALENDAR))
                    DeviceCapability.CALENDAR_WRITE -> runtimePermissionLauncher.launch(
                        arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
                    )
                    DeviceCapability.NOTIFICATIONS_POST -> {
                        if (Build.VERSION.SDK_INT >= 33) runtimePermissionLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
                        else deferred.complete(true)
                    }
                    DeviceCapability.FILES_FOLDER -> folderLauncher.launch(null)
                    DeviceCapability.NOTIFICATION_LISTENER -> deferred.complete(false)
                }
                deferred.await()
            }
        }
    }
    var pane by remember { mutableStateOf(Pane.Chat) }
    val sessions = remember { mutableStateListOf<ChatSession>() }
    var activeId by remember { mutableStateOf<String?>(null) }
    val messages = remember { mutableStateListOf<ChatMessage>() }
    var input by remember { mutableStateOf("") }
    var streaming by remember { mutableStateOf("") }
    var status by remember { mutableStateOf("") }
    var usage by remember { mutableStateOf(TurnUsage()) }
    var busy by remember { mutableStateOf(false) }
    var cancelled by remember { mutableStateOf(false) }
    var turnJob by remember { mutableStateOf<Job?>(null) }
    var model by remember { mutableStateOf("glm-5.3-flash") }
    var models by remember { mutableStateOf(listOf("glm-5.3-flash")) }
    var identity by remember { mutableStateOf(IdentityInfo("SYDEAR Agent", "")) }
    var budget by remember { mutableIntStateOf(30000) }
    var memories by remember { mutableStateOf(listOf<MemoryItem>()) }
    var files by remember { mutableStateOf(listOf<FileItem>()) }
    var notifications by remember { mutableStateOf(listOf<NotificationItem>()) }
    var unread by remember { mutableIntStateOf(0) }
    var creditCap by remember { mutableStateOf(false) }
    var rateWait by remember { mutableStateOf<String?>(null) }
    var resumeAvailable by remember { mutableStateOf(false) }
    var permission by remember { mutableStateOf<space.sydear.agent.agent.ToolPermissionRequest?>(null) }
    var permissionCont by remember { mutableStateOf<kotlinx.coroutines.CompletableDeferred<String>?>(null) }
    val listState = rememberLazyListState()

    suspend fun refreshMeta() {
        try {
            sessions.clear()
            val (list, active) = app.api.listChats()
            sessions.addAll(list)
            if (activeId == null) activeId = active ?: list.firstOrNull()?.id
            models = app.api.models().ifEmpty { models }
            val settings = app.api.settings()
            model = settings.model
            budget = settings.turnBudgetTokens
            identity = app.api.identity()
            memories = app.api.listMemories()
            files = app.api.listFiles()
            val (notes, count) = app.api.listNotifications()
            notifications = notes
            unread = count
        } catch (_: Exception) { }
    }

    LaunchedEffect(Unit) { refreshMeta() }
    LaunchedEffect(activeId) {
        val id = activeId ?: return@LaunchedEffect
        try {
            val chat = app.api.getChat(id)
            messages.clear()
            messages.addAll(chat.messages)
        } catch (_: Exception) { }
    }

    fun persist() {
        val id = activeId ?: UUID.randomUUID().toString().also { activeId = it }
        val title = messages.firstOrNull { it.role == "user" }?.content?.take(60) ?: "แชทใหม่"
        scope.launch {
            try {
                app.api.saveChat(ChatSession(id, title, messages.toList()), setActive = true)
                refreshMeta()
            } catch (_: Exception) { }
        }
    }

    fun startTurn(text: String, resume: Boolean, imageDataUrl: String? = null) {
        if (busy) return
        busy = true
        cancelled = false
        creditCap = false
        rateWait = null
        streaming = ""
        status = "กำลังคิด…"
        turnJob = scope.launch {
            val engine = AgentEngine(
                api = app.api,
                approve = { req ->
                    val always = app.store.allowAlways
                    if (req.scope in always) true
                    else {
                        val deferred = kotlinx.coroutines.CompletableDeferred<String>()
                        permission = req
                        permissionCont = deferred
                        val decision = deferred.await()
                        permission = null
                        permissionCont = null
                        if (decision == "always") {
                            app.store.allowAlways = always + req.scope
                            true
                        } else decision == "once"
                    }
                },
                device = deviceBridge,
                email = email,
                onCheckpoint = { snapshot ->
                    messages.clear()
                    messages.addAll(snapshot)
                    persist()
                },
            )
            val history = messages.toMutableList()
            try {
                usage = engine.runTurn(
                    history = history,
                    userText = text,
                    model = model,
                    identity = identity,
                    turnBudgetTokens = budget,
                    resume = resume,
                    onStatus = { status = it },
                    onAssistantDelta = { streaming = it },
                    onUsage = { usage = it },
                    cancelled = { cancelled },
                    imageDataUrl = imageDataUrl,
                )
                messages.clear()
                messages.addAll(history)
                streaming = ""
                status = ""
                resumeAvailable = false
                persist()
            } catch (e: ApiException) {
                messages.clear()
                messages.addAll(history)
                persist()
                streaming = ""
                when {
                    e.code == "insufficient_credits" || e.status == 402 -> {
                        creditCap = true
                        resumeAvailable = true
                        status = e.message
                    }
                    e.code == "rate_limit" || e.status == 429 -> {
                        rateWait = e.message
                        status = "กำลังรอคิวเนื่องจากเรียกใช้ถี่เกินเพดาน"
                    }
                    e.status == 499 -> status = "หยุดแล้ว"
                    else -> status = e.message
                }
            } catch (e: Exception) {
                messages.clear()
                messages.addAll(history)
                status = e.message ?: "เกิดข้อผิดพลาด"
            } finally {
                busy = false
            }
        }
    }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            ModalDrawerSheet(Modifier.width(320.dp), drawerContainerColor = SurfaceDark) {
                Column(Modifier.fillMaxHeight().padding(16.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Image(
                            painter = painterResource(R.drawable.sydear_logo),
                            contentDescription = "โลโก้",
                            modifier = Modifier.size(44.dp).clip(RoundedCornerShape(12.dp)),
                        )
                        Spacer(Modifier.width(10.dp))
                        Column {
                            Text("SYDEAR Agent", fontWeight = FontWeight.Bold)
                            Text(displayName, color = TextMuted, fontSize = 12.sp)
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    Button(onClick = {
                        activeId = UUID.randomUUID().toString()
                        messages.clear()
                        pane = Pane.Chat
                        scope.launch { drawerState.close() }
                    }, modifier = Modifier.fillMaxWidth()) {
                        Icon(Icons.Default.Add, contentDescription = null)
                        Spacer(Modifier.width(6.dp))
                        Text("แชทใหม่")
                    }
                    Spacer(Modifier.height(8.dp))
                    Text("ประวัติการสนทนา", color = TextMuted, fontSize = 12.sp)
                    LazyColumn(Modifier.weight(1f)) {
                        items(sessions, key = { it.id }) { session ->
                            Row(
                                Modifier.fillMaxWidth().clickable {
                                    activeId = session.id
                                    pane = Pane.Chat
                                    scope.launch { drawerState.close() }
                                }.padding(vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(session.title, modifier = Modifier.weight(1f), maxLines = 1)
                                TextButton(onClick = {
                                    scope.launch {
                                        try { app.api.deleteChat(session.id) } catch (_: Exception) {}
                                        if (activeId == session.id) {
                                            activeId = null
                                            messages.clear()
                                        }
                                        refreshMeta()
                                    }
                                }) { Text("ลบ") }
                            }
                        }
                    }
                    TextButton(onClick = { pane = Pane.Files; scope.launch { drawerState.close() } }) { Text("พื้นที่เก็บไฟล์") }
                    TextButton(onClick = { pane = Pane.Settings; scope.launch { drawerState.close() } }) { Text("ตั้งค่า") }
                }
            }
        },
    ) {
        Scaffold(
            containerColor = Obsidian,
            topBar = {
                TopAppBar(
                    title = {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(20.dp))
                                    .background(SurfaceDark)
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Image(
                                    painter = painterResource(R.drawable.sydear_logo),
                                    contentDescription = "โลโก้ SYDEAR Agent",
                                    modifier = Modifier.size(22.dp).clip(RoundedCornerShape(8.dp)),
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(if (pane == Pane.Chat) identity.agentName else paneTitle(pane), fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                            }
                        }
                    },
                    navigationIcon = {
                        IconButton(
                            onClick = { scope.launch { drawerState.open() } },
                            modifier = Modifier.padding(start = 4.dp).clip(CircleShape).background(SurfaceDark),
                        ) {
                            Icon(Icons.Default.Menu, contentDescription = "เมนู")
                        }
                    },
                    actions = {
                        IconButton(
                            onClick = { pane = Pane.Notifications },
                            modifier = Modifier.padding(end = 4.dp).clip(CircleShape).background(SurfaceDark),
                        ) {
                            BadgedBox(badge = { if (unread > 0) Badge { Text(unread.toString()) } }) {
                                Icon(Icons.Default.Notifications, contentDescription = "การแจ้งเตือน")
                            }
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Obsidian, titleContentColor = TextPrimary),
                )
            },
        ) { padding ->
            Box(Modifier.padding(padding).fillMaxSize()) {
                when (pane) {
                    Pane.Chat -> ChatPane(
                        messages = messages.filter { it.role == "user" || (it.role == "assistant" && it.content.isNotBlank()) },
                        streaming = streaming,
                        status = status,
                        usage = usage,
                        model = model,
                        input = input,
                        busy = busy,
                        creditCap = creditCap,
                        rateWait = rateWait,
                        resumeAvailable = resumeAvailable,
                        credit = credit,
                        listState = listState,
                        onInput = { input = it },
                        assistantName = identity.agentName,
                        onAttach = { pane = Pane.Files },
                        onCamera = {
                            if (androidx.core.content.ContextCompat.checkSelfPermission(
                                    context, Manifest.permission.CAMERA,
                                ) == android.content.pm.PackageManager.PERMISSION_GRANTED
                            ) cameraLauncher.launch(null)
                            else cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                        },
                        hasImage = pendingImageDataUrl != null,
                        onClearImage = { pendingImageDataUrl = null },
                        onSend = {
                            val text = input.trim()
                            val image = pendingImageDataUrl
                            if (text.isNotEmpty() || image != null) {
                                input = ""
                                pendingImageDataUrl = null
                                startTurn(
                                    text.ifBlank { "ช่วยดูรูปนี้หน่อย" } +
                                        if (image != null) "\n[แนบรูปภาพจากกล้อง]" else "",
                                    resume = false,
                                    imageDataUrl = image,
                                )
                            }
                        },
                        onStop = { cancelled = true; turnJob?.cancel() },
                        onResume = { startTurn("", resume = true) },
                    )
                    Pane.Settings -> SettingsScreen(
                        app = app,
                        deviceBridge = deviceBridge,
                        onPickFolder = { folderLauncher.launch(null) },
                        themeMode = themeMode,
                        onThemeMode = onThemeMode,
                        models = models,
                        model = model,
                        identity = identity,
                        budget = budget,
                        memories = memories,
                        sessions = sessions,
                        files = files,
                        notificationsEnabled = app.store.notificationsEnabled,
                        displayName = displayName,
                        credit = credit,
                        baseUrl = app.store.baseUrl,
                        onModel = {
                            model = it
                            scope.launch { try { app.api.saveSettings(model = it) } catch (_: Exception) {} }
                        },
                        onIdentity = { name, persona ->
                            identity = IdentityInfo(name, persona)
                            scope.launch { try { app.api.saveIdentity(name, persona) } catch (_: Exception) {} }
                        },
                        onBudget = {
                            budget = it
                            scope.launch { try { app.api.saveSettings(turnBudgetTokens = it) } catch (_: Exception) {} }
                        },
                        onMemories = { memories = it },
                        onNotifications = { app.store.notificationsEnabled = it },
                        onBaseUrl = { app.store.baseUrl = it },
                        onOpenSession = { id ->
                            activeId = id
                            pane = Pane.Chat
                        },
                        onNewSession = {
                            activeId = UUID.randomUUID().toString()
                            messages.clear()
                            pane = Pane.Chat
                        },
                        onDeleteSession = { id ->
                            scope.launch {
                                try { app.api.deleteChat(id) } catch (_: Exception) {}
                                if (activeId == id) {
                                    activeId = null
                                    messages.clear()
                                }
                                refreshMeta()
                            }
                        },
                        onSignOut = onSignedOut,
                    )
                    Pane.Files -> FilesPane(
                        files = files,
                        onRefresh = { scope.launch { files = app.api.listFiles() } },
                        onUpload = { name, content ->
                            scope.launch {
                                try { app.api.uploadFile(name, content); files = app.api.listFiles() } catch (_: Exception) {}
                            }
                        },
                        onDownload = { file ->
                            scope.launch {
                                try {
                                    val bytes = app.api.downloadFile(file.id)
                                    val dir = File(app.cacheDir, "downloads").apply { mkdirs() }
                                    val out = File(dir, file.name)
                                    out.writeBytes(bytes)
                                    val uri = FileProvider.getUriForFile(app, app.packageName + ".files", out)
                                    val share = Intent(Intent.ACTION_SEND).apply {
                                        type = "application/octet-stream"
                                        putExtra(Intent.EXTRA_STREAM, uri)
                                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                    }
                                    app.startActivity(Intent.createChooser(share, "ดาวน์โหลด").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                } catch (_: Exception) { }
                            }
                        },
                        onDelete = { id ->
                            scope.launch {
                                try { app.api.deleteFile(id); files = app.api.listFiles() } catch (_: Exception) {}
                            }
                        },
                    )
                    Pane.Notifications -> NotificationsPane(
                        items = notifications,
                        onReadAll = {
                            scope.launch {
                                try {
                                    app.api.markNotificationsRead(all = true)
                                    val (notes, count) = app.api.listNotifications()
                                    notifications = notes
                                    unread = count
                                } catch (_: Exception) {}
                            }
                        },
                    )
                }
            }
        }
    }

    permission?.let { req ->
        AlertDialog(
            onDismissRequest = { permissionCont?.complete("deny") },
            title = { Text(req.title) },
            text = { Text(req.text) },
            confirmButton = {
                TextButton(onClick = { permissionCont?.complete("once") }) { Text("อนุญาตครั้งเดียว") }
            },
            dismissButton = {
                Row {
                    TextButton(onClick = { permissionCont?.complete("always") }) { Text("อนุญาตตลอดไป") }
                    TextButton(onClick = { permissionCont?.complete("deny") }) { Text("ปฏิเสธ") }
                }
            },
        )
    }
}

private fun paneTitle(pane: Pane) = when (pane) {
    Pane.Chat -> "แชท"
    Pane.Settings -> "ตั้งค่า"
    Pane.Files -> "พื้นที่เก็บไฟล์"
    Pane.Notifications -> "การแจ้งเตือน"
}

@Composable
private fun ChatPane(
    messages: List<ChatMessage>,
    streaming: String,
    status: String,
    usage: TurnUsage,
    model: String,
    input: String,
    busy: Boolean,
    creditCap: Boolean,
    rateWait: String?,
    resumeAvailable: Boolean,
    credit: Double?,
    assistantName: String,
    listState: androidx.compose.foundation.lazy.LazyListState,
    onInput: (String) -> Unit,
    onAttach: () -> Unit,
    onCamera: () -> Unit = {},
    hasImage: Boolean = false,
    onClearImage: () -> Unit = {},
    onSend: () -> Unit,
    onStop: () -> Unit,
    onResume: () -> Unit,
) {
    val context = LocalContext.current
    val colors = LocalSydearColors.current
    Column(Modifier.fillMaxSize()) {
        if (messages.isEmpty() && streaming.isBlank()) {
            Column(
                Modifier.weight(1f).fillMaxWidth().padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Image(
                    painter = painterResource(R.drawable.sydear_welcome_banner),
                    contentDescription = "ภาพต้อนรับ",
                    modifier = Modifier.fillMaxWidth().height(160.dp).clip(RoundedCornerShape(16.dp)),
                    contentScale = ContentScale.Crop,
                )
                Spacer(Modifier.height(16.dp))
                Text("ยินดีต้อนรับสู่ SYDEAR Agent", fontWeight = FontWeight.Bold, fontSize = 20.sp)
                Text("กรุณาเลือกโมเดล แล้วพิมพ์คำสั่งที่ต้องการ", color = TextMuted, modifier = Modifier.padding(top = 6.dp))
                if (credit != null) Text("เครดิต ${credit.toInt()}", color = TextMuted, modifier = Modifier.padding(top = 4.dp))
            }
        } else {
            LazyColumn(Modifier.weight(1f).padding(horizontal = 16.dp), state = listState) {
                items(messages.size) { idx ->
                    val msg = messages[idx]
                    val mine = msg.role == "user"
                    Column(
                        Modifier.fillMaxWidth().padding(vertical = 8.dp),
                        horizontalAlignment = if (mine) Alignment.End else Alignment.Start,
                    ) {
                        if (mine) {
                            Box(
                                Modifier
                                    .widthIn(max = 300.dp)
                                    .clip(RoundedCornerShape(20.dp, 20.dp, 6.dp, 20.dp))
                                    .background(colors.userBubble)
                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                            ) {
                                Text(msg.content, color = colors.userText)
                            }
                        } else {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(18.dp))
                                    .background(colors.assistantBubble)
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                            ) {
                                MarkdownText(msg.content)
                            }
                        }
                    }
                }
                if (streaming.isNotBlank()) {
                    item {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(18.dp))
                                .background(colors.assistantBubble)
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                        ) { MarkdownText(streaming) }
                    }
                }
            }
        }
        if (status.isNotBlank()) {
            Text(status, color = AccentSoft, modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp), fontSize = 13.sp)
        }
        if (!rateWait.isNullOrBlank()) {
            Text("กำลังรอคิว: $rateWait", color = TextMuted, modifier = Modifier.padding(horizontal = 20.dp))
        }
        if (creditCap) {
            Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    CreditErrors.TOPUP_LABEL,
                    color = AccentSoft,
                    textDecoration = TextDecoration.Underline,
                    modifier = Modifier.clickable { openExternalUrl(context, CreditErrors.TOPUP_URL) }.padding(8.dp),
                )
                if (resumeAvailable) {
                    Button(onClick = onResume) { Text(CreditErrors.RESUME_LABEL) }
                }
            }
        }
        val footer = buildString {
            append(model)
            if (usage.totalTokens > 0) {
                append(" • ${usage.totalTokens} tokens")
                if (usage.rounds > 1) append(" • ${usage.rounds} รอบ")
            }
        }
        Text(
            footer,
            color = TextMuted,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp),
        )
        if (hasImage) {
            Row(Modifier.padding(horizontal = 20.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("แนบรูปจากกล้องแล้ว", color = AccentSoft, fontSize = 13.sp)
                TextButton(onClick = onClearImage) { Text("เอารูปออก") }
            }
        }
        val canSend = (input.trim().isNotEmpty() || hasImage) && !busy
        Row(
            Modifier
                .fillMaxWidth()
                .imePadding()
                .navigationBarsPadding()
                .padding(horizontal = 12.dp, vertical = 10.dp)
                .shadow(8.dp, RoundedCornerShape(28.dp), clip = false)
                .clip(RoundedCornerShape(28.dp))
                .background(colors.composerSurface)
                .border(1.dp, colors.composerBorder, RoundedCornerShape(28.dp))
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            IconButton(
                onClick = onAttach,
                modifier = Modifier.size(40.dp).clip(CircleShape).background(colors.plusButton),
            ) {
                Icon(Icons.Default.Add, contentDescription = "แนบไฟล์", tint = colors.textPrimary)
            }
            IconButton(
                onClick = onCamera,
                modifier = Modifier.size(40.dp).clip(CircleShape).background(colors.plusButton),
            ) {
                Icon(Icons.Default.PhotoCamera, contentDescription = "ถ่ายรูปแนบ", tint = colors.textPrimary)
            }
            BasicTextField(
                value = input,
                onValueChange = onInput,
                enabled = !busy,
                modifier = Modifier.weight(1f).padding(horizontal = 10.dp, vertical = 10.dp),
                textStyle = androidx.compose.ui.text.TextStyle(color = colors.textPrimary, fontSize = 16.sp),
                cursorBrush = SolidColor(colors.accent),
                maxLines = 5,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { if (canSend) onSend() }),
                decorationBox = { inner ->
                    if (input.isBlank()) {
                        Text("ถาม $assistantName", color = colors.textMuted, fontSize = 16.sp)
                    }
                    inner()
                },
            )
            val sendBg = when {
                busy -> colors.danger
                canSend -> colors.sendEnabled
                else -> colors.sendDisabled
            }
            val sendTint = when {
                busy -> Color.White
                canSend -> colors.sendEnabledIcon
                else -> colors.sendDisabledIcon
            }
            IconButton(
                onClick = { if (busy) onStop() else if (canSend) onSend() },
                modifier = Modifier.size(40.dp).clip(CircleShape).background(sendBg),
            ) {
                Icon(
                    if (busy) Icons.Default.Stop else Icons.Filled.ArrowUpward,
                    contentDescription = if (busy) "หยุด" else "ส่ง",
                    tint = sendTint,
                )
            }
        }
    }
}

@Composable
private fun SettingsPane(
    app: SydearApp,
    deviceBridge: AndroidDeviceBridge,
    onPickFolder: () -> Unit,
    models: List<String>,
    model: String,
    identity: IdentityInfo,
    budget: Int,
    memories: List<MemoryItem>,
    notificationsEnabled: Boolean,
    displayName: String,
    credit: Double?,
    baseUrl: String,
    onModel: (String) -> Unit,
    onIdentity: (String, String) -> Unit,
    onBudget: (Int) -> Unit,
    onDeleteMemory: (String) -> Unit,
    onNotifications: (Boolean) -> Unit,
    onBaseUrl: (String) -> Unit,
    onSignOut: () -> Unit,
) {
    var name by remember { mutableStateOf(identity.agentName) }
    var persona by remember { mutableStateOf(identity.agentPersona) }
    var budgetText by remember { mutableStateOf(budget.toString()) }
    var url by remember { mutableStateOf(baseUrl) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
        Text("บัญชี", fontWeight = FontWeight.Bold)
        Text(displayName, color = TextMuted)
        if (credit != null) Text("เครดิตคงเหลือ ${credit.toInt()} · ใช้เครดิต SYDEAR Gateway", color = TextMuted)
        Spacer(Modifier.height(12.dp))
        DevicePermissionsSection(app = app, bridge = deviceBridge, onPickFolder = onPickFolder)
        Spacer(Modifier.height(12.dp))
        Text("โมเดล", fontWeight = FontWeight.Bold)
        models.forEach { item ->
            FilterChip(selected = item == model, onClick = { onModel(item) }, label = { Text(item) }, modifier = Modifier.padding(end = 6.dp, bottom = 6.dp))
        }
        Spacer(Modifier.height(12.dp))
        Text("ตัวตนผู้ช่วย", fontWeight = FontWeight.Bold)
        OutlinedTextField(name, { name = it }, label = { Text("ชื่อผู้ช่วย") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(persona, { persona = it }, label = { Text("บุคลิก") }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
        Button(onClick = { onIdentity(name, persona) }, modifier = Modifier.padding(top = 8.dp)) { Text("บันทึกตัวตน") }
        Spacer(Modifier.height(12.dp))
        Text("เพดานงบต่องาน (tokens)", fontWeight = FontWeight.Bold)
        Text("ใส่ 0 เพื่อไม่จำกัด", color = TextMuted, fontSize = 12.sp)
        OutlinedTextField(budgetText, { budgetText = it.filter { ch -> ch.isDigit() } }, modifier = Modifier.fillMaxWidth())
        Button(onClick = { onBudget(budgetText.toIntOrNull() ?: 30000) }, modifier = Modifier.padding(top = 8.dp)) { Text("บันทึกเพดานงบ") }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            Text("การแจ้งเตือน", modifier = Modifier.weight(1f))
            Switch(checked = notificationsEnabled, onCheckedChange = onNotifications)
        }
        Spacer(Modifier.height(12.dp))
        Text("ความจำที่เรียนรู้", fontWeight = FontWeight.Bold)
        if (memories.isEmpty()) Text("ยังไม่มีความจำ", color = TextMuted)
        memories.forEach { mem ->
            Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(mem.text, modifier = Modifier.weight(1f))
                TextButton(onClick = { onDeleteMemory(mem.id) }) { Text("ลบ") }
            }
        }
        Spacer(Modifier.height(12.dp))
        Text("ตั้งค่าขั้นสูง", fontWeight = FontWeight.Bold)
        OutlinedTextField(url, { url = it }, label = { Text("ที่อยู่เซิร์ฟเวอร์") }, modifier = Modifier.fillMaxWidth())
        Button(onClick = { onBaseUrl(url) }, modifier = Modifier.padding(top = 8.dp)) { Text("บันทึกที่อยู่เซิร์ฟเวอร์") }
        Spacer(Modifier.height(16.dp))
        Button(onClick = onSignOut) { Text("ออกจากระบบ") }
    }
}

@Composable
private fun FilesPane(
    files: List<FileItem>,
    onRefresh: () -> Unit,
    onUpload: (String, String) -> Unit,
    onDownload: (FileItem) -> Unit,
    onDelete: (String) -> Unit,
) {
    var name by remember { mutableStateOf("บันทึก.txt") }
    var content by remember { mutableStateOf("") }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            now = System.currentTimeMillis()
            kotlinx.coroutines.delay(1000)
        }
    }
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("ไฟล์จะถูกลบอัตโนมัติภายใน 1 ชั่วโมง กรุณาดาวน์โหลดเก็บไว้", color = TextMuted)
        OutlinedTextField(name, { name = it }, label = { Text("ชื่อไฟล์") }, modifier = Modifier.fillMaxWidth())
        OutlinedTextField(content, { content = it }, label = { Text("เนื้อหาไฟล์") }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp))
        Row {
            Button(onClick = { onUpload(name, content) }, modifier = Modifier.padding(top = 8.dp)) { Text("อัปโหลดไฟล์") }
            TextButton(onClick = onRefresh, modifier = Modifier.padding(top = 8.dp)) { Text("รีเฟรช") }
        }
        if (files.isEmpty()) {
            Text("ยังไม่มีไฟล์ที่บันทึกไว้", color = TextMuted, modifier = Modifier.padding(top = 12.dp))
        }
        LazyColumn {
            items(files, key = { it.id }) { file ->
                Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                    Text(file.name, fontWeight = FontWeight.Bold)
                    Text("${file.sizeBytes} ไบต์ · ${TtlFormat.remaining(file.expiresAt, now)}", color = TextMuted, fontSize = 12.sp)
                    Row {
                        TextButton(onClick = { onDownload(file) }) { Text("ดาวน์โหลด") }
                        TextButton(onClick = { onDelete(file.id) }) { Text("ลบไฟล์") }
                    }
                }
            }
        }
    }
}

@Composable
private fun NotificationsPane(
    items: List<NotificationItem>,
    onReadAll: () -> Unit,
) {
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Button(onClick = onReadAll) { Text("อ่านทั้งหมดแล้ว") }
        if (items.isEmpty()) {
            Text("ยังไม่มีการแจ้งเตือน", color = TextMuted, modifier = Modifier.padding(top = 12.dp))
        }
        LazyColumn {
            items(items, key = { it.id }) { item ->
                Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                    Text(item.title.ifBlank { "การแจ้งเตือน" }, fontWeight = FontWeight.Bold)
                    Text(item.body, color = TextMuted)
                }
            }
        }
    }
}


private fun bitmapToDataUrl(bitmap: android.graphics.Bitmap): String {
    var quality = 80
    var bytes: ByteArray
    do {
        val out = java.io.ByteArrayOutputStream()
        bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, quality, out)
        bytes = out.toByteArray()
        quality -= 15
    } while (bytes.size > 160_000 && quality >= 20)
    return "data:image/jpeg;base64," + android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)
}
