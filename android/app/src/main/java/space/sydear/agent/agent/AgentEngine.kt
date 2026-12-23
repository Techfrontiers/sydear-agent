package space.sydear.agent.agent

import org.json.JSONArray
import org.json.JSONObject
import space.sydear.agent.data.ApiException
import space.sydear.agent.data.ChatMessage
import space.sydear.agent.data.IdentityInfo
import space.sydear.agent.data.SydearApi
import space.sydear.agent.device.DeviceBridge
import space.sydear.agent.device.UnavailableDeviceBridge
import space.sydear.agent.device.missingPermissionMessage
import space.sydear.agent.device.requiredCapability
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

data class ToolPermissionRequest(
    val name: String,
    val title: String,
    val text: String,
    val scope: String,
)

data class TurnUsage(
    val promptTokens: Int = 0,
    val completionTokens: Int = 0,
    val totalTokens: Int = 0,
    val rounds: Int = 0,
)

class AgentEngine(
    private val api: SydearApi,
    private val approve: suspend (ToolPermissionRequest) -> Boolean,
    private val device: DeviceBridge = UnavailableDeviceBridge(),
    private val email: String = "",
    private val onCheckpoint: suspend (List<ChatMessage>) -> Unit = {},
) {
    suspend fun runTurn(
        history: MutableList<ChatMessage>,
        userText: String,
        model: String,
        identity: IdentityInfo,
        turnBudgetTokens: Int,
        resume: Boolean,
        onStatus: (String) -> Unit,
        onAssistantDelta: (String) -> Unit,
        onUsage: (TurnUsage) -> Unit,
        cancelled: () -> Boolean,
        imageDataUrl: String? = null,
    ): TurnUsage {
        if (!resume) {
            history += ChatMessage("user", userText)
        }
        val plainUserText = if (resume) {
            history.lastOrNull { it.role == "user" }?.content.orEmpty()
        } else userText
        var usage = TurnUsage()
        var rounds = 0
        var calls = 0
        val callCounts = mutableMapOf<String, Int>()
        val failedCalls = mutableSetOf<String>()
        val turnStart = history.size - if (resume) 0 else 1

        while (rounds < ToolCatalog.MAX_ROUNDS) {
            if (cancelled()) throw ApiException(499, "หยุดแล้ว")
            rounds++
            onStatus(if (rounds == 1) "กำลังคิด…" else "กำลังวิเคราะห์ผลลัพธ์และวางแผนขั้นถัดไป…")
            val activeTurn = history.drop(turnStart.coerceAtLeast(0))
            val tools = ToolCatalog.selectForContext(plainUserText, history, activeTurn)
            val messages = JSONArray()
            messages.put(
                JSONObject().put("role", "system").put(
                    "content",
                    ToolCatalog.livingSystemPrompt(
                        identity.agentName,
                        identity.agentPersona,
                        email,
                        model,
                        bangkokNow(),
                    ),
                ),
            )
            history.forEachIndexed { idx, msg ->
                val obj = serializeMessage(msg, oldTool = true)
                if (!imageDataUrl.isNullOrBlank() && idx == turnStart && msg.role == "user") {
                    obj.put(
                        "content",
                        JSONArray()
                            .put(JSONObject().put("type", "text").put("text", msg.content))
                            .put(
                                JSONObject().put("type", "image_url")
                                    .put("image_url", JSONObject().put("url", imageDataUrl)),
                            ),
                    )
                }
                messages.put(obj)
            }
            val streamed = StringBuilder()
            val result = api.streamChat(
                model = model,
                messages = messages,
                tools = tools,
                onDelta = { piece ->
                    streamed.append(piece)
                    onAssistantDelta(streamed.toString())
                },
                cancelled = cancelled,
            )
            usage = TurnUsage(
                promptTokens = usage.promptTokens + result.promptTokens,
                completionTokens = usage.completionTokens + result.completionTokens,
                totalTokens = usage.totalTokens + result.totalTokens,
                rounds = rounds,
            )
            onUsage(usage)
            if (turnBudgetTokens > 0 && usage.totalTokens >= turnBudgetTokens) {
                if (result.content.isNotBlank()) history += ChatMessage("assistant", result.content)
                onStatus("ถึงเพดานงบต่องานแล้ว")
                onCheckpoint(history.toList())
                return usage
            }
            if (result.toolCalls.isEmpty()) {
                history += ChatMessage("assistant", result.content)
                return usage
            }
            if (rounds == ToolCatalog.MAX_ROUNDS || calls + result.toolCalls.size > ToolCatalog.MAX_CALLS) {
                throw ApiException(400, "หยุดก่อนเรียกเครื่องมือเพิ่ม เพราะถึงเพดานงานนี้")
            }
            val toolCallsJson = JSONArray()
            result.toolCalls.forEach { call ->
                toolCallsJson.put(
                    JSONObject()
                        .put("id", call.id)
                        .put("type", "function")
                        .put("function", JSONObject().put("name", call.name).put("arguments", call.arguments.ifBlank { "{}" })),
                )
            }
            history += ChatMessage(
                role = "assistant",
                content = result.content,
                toolCallsJson = toolCallsJson.toString(),
            )
            for (call in result.toolCalls) {
                if (cancelled()) throw ApiException(499, "หยุดแล้ว")
                calls++
                onStatus(ToolCatalog.statusLabel(call.name))
                val parsed = parseArgs(call.arguments)
                val sig = call.name + ":" + canonicalArgs(parsed)
                val prev = callCounts[sig] ?: 0
                val output = when {
                    failedCalls.contains(sig) || prev >= 2 ->
                        "คำเตือนระบบ: คุณเพิ่งเรียกเครื่องมือ ${call.name} ด้วยพารามิเตอร์เดิมซ้ำแล้ว กรุณาเปลี่ยนพารามิเตอร์ ลองเครื่องมืออื่น หรือสรุปคำตอบจากข้อมูลที่มีอยู่ทันที"
                    else -> {
                        callCounts[sig] = prev + 1
                        val allowed = approveTool(call.name)
                        if (!allowed) {
                            "ผู้ใช้ปฏิเสธการอนุญาตให้ใช้เครื่องมือนี้"
                        } else {
                            val raw = executeTool(call.name, parsed)
                            if (isToolError(raw)) {
                                failedCalls += sig
                                raw + "\n[คำแนะนำ: ตรวจสอบพารามิเตอร์แล้วลองใหม่ หรือเปลี่ยนไปใช้เครื่องมืออื่น/สรุปข้อจำกัดให้ผู้ใช้]"
                            } else raw
                        }
                    }
                }
                history += ChatMessage(
                    role = "tool",
                    content = ToolCatalog.pruneToolOutput(output, ToolCatalog.CURRENT_TOOL_MAX_CHARS, old = false),
                    toolCallId = call.id,
                    name = call.name,
                )
            }
            onCheckpoint(history.toList())
        }
        return usage
    }

    private suspend fun approveTool(name: String): Boolean {
        if (!ToolCatalog.needsApproval(name)) return true
        return approve(ToolCatalog.permissionCopy(name))
    }

    private suspend fun executeTool(name: String, args: JSONObject): String {
        return try {
            val capability = requiredCapability(name)
            if (capability != null && !device.ensure(capability)) {
                return missingPermissionMessage(capability)
            }
            when (name) {
                "local_clock" -> {
                    val tz = args.optString("timezone").ifBlank { "Asia/Bangkok" }
                    val fmt = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale("th", "TH"))
                    fmt.timeZone = TimeZone.getTimeZone(tz)
                    "เวลาปัจจุบัน: ${fmt.format(Date())} ($tz)"
                }
                "web_search" -> api.webSearch(args.optString("query"), args.optInt("limit").takeIf { args.has("limit") }).toString()
                "web_fetch" -> api.webFetch(args.optString("url"), args.optInt("max_chars").takeIf { args.has("max_chars") }).toString()
                "account_status" -> api.accountStatus().let {
                    JSONObject()
                        .put("email", it.email)
                        .put("credit_balance_spu", it.creditBalanceSpu)
                        .put("approx_thb", it.approxThb)
                        .put("console_url", it.consoleUrl)
                        .toString()
                }
                "file_list" -> JSONObject().put("ok", true).put(
                    "files",
                    JSONArray(api.listFiles().map { JSONObject().put("id", it.id).put("name", it.name).put("size_bytes", it.sizeBytes) }),
                ).toString()
                "file_read" -> {
                    val file = resolveWorkspaceFile(args) ?: return JSONObject().put("ok", false).put("error", "ไม่พบไฟล์").toString()
                    val body = api.getFile(file.id)
                    JSONObject()
                        .put("ok", true)
                        .put("id", body.optString("id", file.id))
                        .put("name", body.optString("name", file.name))
                        .put("content", body.optString("content").take(24_000))
                        .toString()
                }
                "file_write" -> {
                    val saved = api.uploadFile(args.optString("name", "note.txt"), args.optString("content"), args.optString("mime_type").ifBlank { null })
                    JSONObject().put("ok", true).put("id", saved.id).put("name", saved.name).put("download_url", saved.downloadUrl).toString()
                }
                "file_delete" -> {
                    val file = resolveWorkspaceFile(args) ?: return JSONObject().put("ok", false).put("error", "ไม่พบไฟล์").toString()
                    api.deleteFile(file.id)
                    JSONObject().put("ok", true).put("id", file.id).put("deleted", true).toString()
                }
                "memory_list" -> api.listMemories().joinToString("\n") { "- ${it.text}" }.ifBlank { "ยังไม่มีความจำ" }
                "memory_save" -> {
                    val saved = api.createMemory(args.optString("fact"), args.optString("category").ifBlank { null })
                    if (saved.optBoolean("duplicate")) "มีข้อมูลนี้อยู่ในความจำแล้ว ไม่ต้องบันทึกซ้ำ"
                    else "บันทึกความจำแล้ว: " + (saved.optJSONObject("memory")?.optString("text") ?: args.optString("fact"))
                }
                "memory_forget" -> {
                    val query = args.optString("query_or_id").trim()
                    val memories = api.listMemories()
                    val match = memories.filter { it.id == query || it.text.contains(query, ignoreCase = true) }
                    if (match.isEmpty()) "ไม่ได้ลบความจำ: ไม่พบรายการที่ตรงกัน"
                    else {
                        match.forEach { api.deleteMemory(it.id) }
                        "ลบความจำแล้ว: " + match.joinToString(" | ") { it.text }
                    }
                }
                "identity_update" -> {
                    val current = api.identity()
                    val saved = api.saveIdentity(
                        if (args.has("agent_name")) args.optString("agent_name") else current.agentName,
                        if (args.has("agent_persona")) args.optString("agent_persona") else current.agentPersona,
                    )
                    JSONObject().put("ok", true).put("agent_name", saved.agentName).put("agent_persona", saved.agentPersona).toString()
                }
                "artifact_publish" -> api.createArtifact(args.optString("title"), args.optString("html")).toString()
                "artifact_list" -> JSONObject().put("ok", true).put("artifacts", api.listArtifacts()).toString()
                "artifact_delete" -> {
                    api.deleteArtifact(args.optString("id"))
                    JSONObject().put("ok", true).put("deleted", true).put("id", args.optString("id")).toString()
                }
                "routine_list" -> JSONObject().put("ok", true).put("routines", api.listRoutines()).toString()
                "routine_create" -> api.createRoutine(
                    JSONObject()
                        .put("name", args.optString("name"))
                        .put("prompt", args.optString("prompt"))
                        .put("schedule_type", args.optString("schedule_type"))
                        .put("schedule_value", args.optString("schedule_value"))
                        .put("timezone", args.optString("timezone").ifBlank { "Asia/Bangkok" })
                        .put("deliver_to", args.optString("deliver_to").ifBlank { "chat" })
                        .put("enabled", true),
                ).toString()
                "routine_toggle" -> api.updateRoutine(args.optString("id"), JSONObject().put("enabled", args.optBoolean("enabled"))).toString()
                "routine_delete" -> {
                    api.deleteRoutine(args.optString("id"))
                    JSONObject().put("ok", true).put("deleted", true).put("id", args.optString("id")).toString()
                }
                "skill_list" -> JSONObject().put("ok", true).put("skills", api.listSkills()).toString()
                "skill_save" -> {
                    val payload = JSONObject()
                        .put("name", args.optString("name"))
                        .put("instructions", args.optString("instructions"))
                        .put("description", args.optString("description"))
                        .put("enabled", true)
                    if (args.has("slug")) payload.put("slug", args.optString("slug"))
                    val id = args.optString("id")
                    if (id.isNotBlank()) api.updateSkill(id, payload).toString() else api.createSkill(payload).toString()
                }
                "skill_delete" -> {
                    api.deleteSkill(args.optString("id"))
                    JSONObject().put("ok", true).put("deleted", true).put("id", args.optString("id")).toString()
                }
                "job_list" -> JSONObject().put("ok", true).put("jobs", api.listJobs()).toString()
                "job_start" -> api.createJob(JSONObject().put("title", args.optString("title")).put("prompt", args.optString("prompt"))).toString()
                "connector_draft" -> {
                    val connectors = api.listConnectors()
                    val key = args.optString("connector").trim()
                    var found: JSONObject? = null
                    for (i in 0 until connectors.length()) {
                        val c = connectors.optJSONObject(i) ?: continue
                        if (!c.optBoolean("enabled", true)) continue
                        if (c.optString("id") == key || c.optString("name").equals(key, true) || c.optString("name").contains(key, true)) {
                            found = c
                            break
                        }
                    }
                    if (found == null) {
                        val names = (0 until connectors.length()).mapNotNull { connectors.optJSONObject(it)?.optString("name") }
                        "ไม่พบตัวเชื่อมต่อชื่อนี้ ตัวเชื่อมต่อที่ใช้ได้: " + names.joinToString(", ").ifBlank { "(ไม่มี)" }
                    } else {
                        api.createDraft(
                            JSONObject()
                                .put("connectorId", found.optString("id"))
                                .put("action", args.optString("action").ifBlank { "message" })
                                .put("title", args.optString("title"))
                                .put("recipient", args.optString("recipient"))
                                .put("body", args.optString("body")),
                        )
                        "สร้างฉบับร่างสำหรับ \"${found.optString("name")}\" แล้ว สถานะ: รอการยืนยัน (ยังไม่ได้ส่ง) แจ้งผู้ใช้ให้เปิดหน้าตั้งค่าเพื่อตรวจและกดยืนยันส่งจริง"
                    }
                }
                "compute_status" -> api.compute("status").toString()
                "compute_wake" -> api.compute("wake").toString()
                "compute_pause" -> api.compute("pause").toString()
                "compute_exec" -> api.compute("exec", JSONObject().put("command", args.optString("command")).put("cwd", args.optString("cwd"))).toString()
                "compute_read_file" -> api.compute("read-file", JSONObject().put("path", args.optString("path"))).toString()
                "compute_write_file" -> api.compute("write-file", JSONObject().put("path", args.optString("path")).put("content", args.optString("content"))).toString()
                "compute_screenshot" -> {
                    val shot = api.compute("screenshot")
                    if (shot.isNull("bytes") || shot.optString("bytes").isBlank()) "เครื่องนี้ไม่มีเดสก์ท็อปให้จับภาพ"
                    else "จับภาพหน้าจอเครื่องทำงานแล้ว"
                }
                "get_location" -> device.getLocation(args.optBoolean("high_accuracy")).toString()
                "device_status" -> device.deviceStatus().toString()
                "device_calendar_list" -> device.calendarList(args.optInt("days", 7), args.optInt("limit", 20)).toString()
                "device_calendar_create" -> device.calendarCreate(
                    args.optString("title"),
                    args.optString("start"),
                    args.optString("end").ifBlank { null },
                    args.optString("description").ifBlank { null },
                    args.optString("location").ifBlank { null },
                ).toString()
                "device_notifications_read" -> device.notificationsRead(args.optInt("limit", 20)).toString()
                "device_notify" -> device.notify(args.optString("title"), args.optString("body")).toString()
                "device_files_list" -> device.filesList(args.optString("path")).toString()
                "device_files_read" -> device.filesRead(args.optString("path")).toString()
                "device_files_write" -> device.filesWrite(args.optString("path"), args.optString("content")).toString()
                else -> "ยังไม่รองรับเครื่องมือ $name บนแอปนี้"
            }
        } catch (e: Exception) {
            "เครื่องมือ $name ทำงานพลาด: ${e.message}"
        }
    }

    private suspend fun resolveWorkspaceFile(args: JSONObject) =
        api.listFiles().let { files ->
            val id = args.optString("id")
            val name = args.optString("name")
            files.find { it.id == id } ?: files.find { it.name == name } ?: files.find { it.name.equals(name, true) }
        }

    private fun serializeMessage(msg: ChatMessage, oldTool: Boolean): JSONObject {
        val content = if (msg.role == "tool" && oldTool) {
            ToolCatalog.pruneToolOutput(msg.content, ToolCatalog.OLD_TOOL_MAX_CHARS, old = true)
        } else msg.content
        val obj = JSONObject().put("role", msg.role).put("content", content)
        if (!msg.toolCallId.isNullOrBlank()) obj.put("tool_call_id", msg.toolCallId)
        // Do not send "name" on tool messages: upstream rejects it with 400.
        if (!msg.toolCallsJson.isNullOrBlank()) obj.put("tool_calls", JSONArray(msg.toolCallsJson))
        return obj
    }

    private fun parseArgs(arguments: String): JSONObject {
        if (arguments.isBlank()) return JSONObject()
        return try {
            JSONObject(arguments)
        } catch (_: Exception) {
            JSONObject()
        }
    }

    private fun canonicalArgs(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is JSONObject -> {
            val keys = value.keys().asSequence().toList().sorted()
            keys.joinToString(prefix = "{", postfix = "}") { key ->
                JSONObject.quote(key) + ":" + canonicalArgs(value.opt(key))
            }
        }
        is JSONArray -> (0 until value.length()).joinToString(prefix = "[", postfix = "]") { canonicalArgs(value.opt(it)) }
        is String -> JSONObject.quote(value)
        else -> value.toString()
    }

    private fun isToolError(text: String): Boolean {
        val s = text.trim()
        if (s.startsWith("เครื่องมือ ") && s.contains("ทำงานพลาด:")) return true
        if (s.startsWith("{")) {
            return try {
                JSONObject(s).optBoolean("ok", true).not()
            } catch (_: Exception) {
                false
            }
        }
        return false
    }

    private fun bangkokNow(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("Asia/Bangkok")
        return fmt.format(Date()) + " (Asia/Bangkok, UTC+7)"
    }
}
