package space.sydear.agent.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import space.sydear.agent.agent.CreditErrors
import space.sydear.agent.agent.SseParser
import space.sydear.agent.agent.StreamResult
import java.util.concurrent.TimeUnit

class SydearApi(
    private val baseUrlProvider: () -> String,
    private val tokenProvider: () -> String?,
    private val client: OkHttpClient = defaultClient(),
) {
    constructor(store: SecureStore) : this({ store.baseUrl }, { store.accessToken })

    private val jsonType = "application/json; charset=utf-8".toMediaType()

    private fun url(path: String) = baseUrlProvider().trimEnd('/') + path

    private fun authed(builder: Request.Builder): Request.Builder {
        val token = tokenProvider()
        if (!token.isNullOrBlank()) builder.header("Authorization", "Bearer $token")
        builder.header("Accept", "application/json")
        return builder
    }

    private fun parseError(res: Response, body: String): ApiException {
        var message = body
        var code: String? = null
        try {
            val obj = JSONObject(body)
            message = obj.optString("error").ifBlank { obj.optString("message") }.ifBlank { body }
            code = obj.optString("code").ifBlank { null }
        } catch (_: Exception) { }
        val classified = CreditErrors.classify(res.code, message, code)
        val retry = res.header("Retry-After")?.toLongOrNull()?.times(1000)
        return ApiException(res.code, classified.message.ifBlank { message }, code ?: if (classified.creditCap) "insufficient_credits" else if (classified.rateLimited) "rate_limit" else null, retry)
    }

    private suspend fun request(
        path: String,
        method: String = "GET",
        json: JSONObject? = null,
    ): JSONObject = withContext(Dispatchers.IO) {
        val builder = authed(Request.Builder().url(url(path)))
        val body = json?.toString()?.toRequestBody(jsonType)
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post(body ?: "{}".toRequestBody(jsonType))
            "PUT" -> builder.put(body ?: "{}".toRequestBody(jsonType))
            "DELETE" -> if (body != null) builder.delete(body) else builder.delete()
            else -> builder.method(method, body)
        }
        client.newCall(builder.build()).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) throw parseError(res, text)
            if (text.isBlank()) JSONObject() else JSONObject(text)
        }
    }

    suspend fun me(): MeResponse {
        val obj = request("/api/me")
        return MeResponse(
            authenticated = obj.optBoolean("authenticated", true),
            userId = obj.optString("userId"),
            email = obj.optString("email"),
            displayName = obj.optString("displayName"),
            creditBalance = if (obj.has("creditBalance") && !obj.isNull("creditBalance")) obj.optDouble("creditBalance") else null,
            loginUrl = obj.optString("loginUrl", "https://portal.sydear.space"),
        )
    }

    suspend fun models(): List<String> {
        val obj = request("/api/models")
        val arr = obj.optJSONArray("models") ?: JSONArray()
        return (0 until arr.length()).map { arr.getString(it) }
    }

    suspend fun settings(): SettingsInfo = settingsFrom(request("/api/settings"))

    suspend fun saveSettings(model: String? = null, turnBudgetTokens: Int? = null): SettingsInfo {
        val body = JSONObject()
        if (model != null) body.put("model", model)
        if (turnBudgetTokens != null) body.put("turnBudgetTokens", turnBudgetTokens)
        return settingsFrom(request("/api/settings", "PUT", body))
    }

    suspend fun saveSettingsPatch(body: JSONObject): SettingsInfo =
        settingsFrom(request("/api/settings", "PUT", body))

    suspend fun issueSydearKey(): SettingsInfo {
        request("/api/gateway/issue-key", "POST", JSONObject())
        return settings()
    }

    private fun settingsFrom(obj: JSONObject): SettingsInfo {
        val telegram = obj.optJSONObject("telegram")
        return SettingsInfo(
            model = obj.optString("model", "glm-5.3-flash"),
            turnBudgetTokens = obj.optInt("turnBudgetTokens", 30000),
            computeProvider = obj.optString("computeProvider", "none"),
            instaboxMachineId = obj.optString("instaboxMachineId"),
            instaboxMachineName = obj.optString("instaboxMachineName"),
            telegramOwnerId = obj.optString("telegramOwnerId"),
            telegramEnabled = obj.optBoolean("telegramEnabled"),
            hasSydearKey = obj.optBoolean("hasSydearKey"),
            sydearKeyMask = obj.optString("sydearKeyMask"),
            hasInstaboxKey = obj.optBoolean("hasInstaboxKey"),
            instaboxKeyMask = obj.optString("instaboxKeyMask"),
            hasTelegramToken = obj.optBoolean("hasTelegramToken"),
            telegramTokenMask = obj.optString("telegramTokenMask"),
            telegramState = telegram?.optString("state").orEmpty(),
        )
    }

    suspend fun identity(): IdentityInfo {
        val obj = request("/api/identity")
        return IdentityInfo(obj.optString("agent_name", "SYDEAR Agent"), obj.optString("agent_persona"))
    }

    suspend fun saveIdentity(name: String, persona: String): IdentityInfo {
        val obj = request("/api/identity", "PUT", JSONObject().put("agent_name", name).put("agent_persona", persona))
        return IdentityInfo(obj.optString("agent_name"), obj.optString("agent_persona"))
    }

    suspend fun accountStatus(): AccountStatus {
        val obj = request("/api/account-status")
        return AccountStatus(
            email = obj.optString("email"),
            creditBalanceSpu = if (obj.isNull("credit_balance_spu")) null else obj.optDouble("credit_balance_spu"),
            approxThb = if (obj.isNull("approx_thb")) null else obj.optDouble("approx_thb"),
            consoleUrl = obj.optString("console_url", CreditErrors.TOPUP_URL),
        )
    }

    suspend fun listChats(): Pair<List<ChatSession>, String?> {
        val obj = try {
            request("/api/chats")
        } catch (e: ApiException) {
            if (e.status == 404) request("/api/sessions") else throw e
        }
        val arr = obj.optJSONArray("sessions") ?: JSONArray()
        val sessions = (0 until arr.length()).map { i -> sessionFrom(arr.getJSONObject(i), includeMessages = false) }
        val active = obj.optString("activeSessionId").ifBlank { null }
        return sessions to active
    }

    suspend fun getChat(id: String): ChatSession {
        val obj = request("/api/sessions/${java.net.URLEncoder.encode(id, "UTF-8")}")
        return sessionFrom(obj.getJSONObject("session"), includeMessages = true)
    }

    suspend fun saveChat(session: ChatSession, setActive: Boolean) {
        val messages = JSONArray()
        session.messages.forEach { msg ->
            val item = JSONObject().put("role", msg.role).put("content", msg.content)
            if (!msg.toolCallId.isNullOrBlank()) item.put("tool_call_id", msg.toolCallId)
            if (!msg.name.isNullOrBlank()) item.put("name", msg.name)
            if (!msg.toolCallsJson.isNullOrBlank()) item.put("tool_calls", JSONArray(msg.toolCallsJson))
            messages.put(item)
        }
        request(
            "/api/sessions/${java.net.URLEncoder.encode(session.id, "UTF-8")}",
            "PUT",
            JSONObject()
                .put("title", session.title)
                .put("messages", messages)
                .put("setActive", setActive),
        )
    }

    suspend fun deleteChat(id: String) {
        request("/api/sessions/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listMemories(): List<MemoryItem> {
        val arr = request("/api/memories").optJSONArray("memories") ?: JSONArray()
        return (0 until arr.length()).map { i ->
            val m = arr.getJSONObject(i)
            MemoryItem(
                id = m.optString("id"),
                text = m.optString("text"),
                category = m.optString("category"),
                enabled = m.optBoolean("enabled", true),
                source = m.optString("source"),
            )
        }
    }

    suspend fun deleteMemory(id: String) {
        request("/api/memories/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listFiles(): List<FileItem> {
        val arr = request("/api/files").optJSONArray("files") ?: JSONArray()
        return (0 until arr.length()).map { i -> fileFrom(arr.getJSONObject(i)) }
    }

    suspend fun uploadFile(name: String, content: String, mime: String? = null): FileItem {
        val body = JSONObject().put("name", name).put("content", content)
        if (!mime.isNullOrBlank()) body.put("mime_type", mime)
        val obj = request("/api/files", "POST", body)
        val file = obj.optJSONObject("file") ?: obj
        return fileFrom(file)
    }

    suspend fun downloadFile(id: String): ByteArray = withContext(Dispatchers.IO) {
        val builder = authed(Request.Builder().url(url("/api/files/${java.net.URLEncoder.encode(id, "UTF-8")}/download")).get())
        client.newCall(builder.build()).execute().use { res ->
            val bytes = res.body?.bytes() ?: ByteArray(0)
            if (!res.isSuccessful) throw parseError(res, bytes.toString(Charsets.UTF_8))
            bytes
        }
    }

    suspend fun deleteFile(id: String) {
        request("/api/files/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listNotifications(): Pair<List<NotificationItem>, Int> {
        val obj = request("/api/notifications?limit=50")
        val arr = obj.optJSONArray("notifications") ?: JSONArray()
        val items = (0 until arr.length()).map { i ->
            val n = arr.getJSONObject(i)
            NotificationItem(
                id = n.optString("id"),
                title = n.optString("title"),
                body = n.optString("body"),
                readAt = if (n.isNull("read_at")) null else n.optLong("read_at"),
                createdAt = n.optLong("created_at"),
            )
        }
        return items to obj.optInt("unread_count")
    }

    suspend fun markNotificationsRead(all: Boolean = true, id: String? = null) {
        val body = JSONObject()
        if (all) body.put("all", true) else body.put("id", id)
        request("/api/notifications/read", "POST", body)
    }

    suspend fun exchangeToken(code: String, verifier: String): String = withContext(Dispatchers.IO) {
        val payload = JSONObject()
            .put("grant_type", "authorization_code")
            .put("code", code)
            .put("code_verifier", verifier)
            .put("redirect_uri", "sydearagent://auth/callback")
        val builder = Request.Builder()
            .url(url("/api/mobile/token"))
            .post(payload.toString().toRequestBody(jsonType))
            .header("Accept", "application/json")
        client.newCall(builder.build()).execute().use { res ->
            val text = res.body?.string().orEmpty()
            if (!res.isSuccessful) throw parseError(res, text)
            JSONObject(text).getString("access_token")
        }
    }

    suspend fun revoke() {
        try { request("/api/mobile/revoke", "POST", JSONObject()) } catch (_: Exception) { }
    }

    suspend fun streamChat(
        model: String,
        messages: JSONArray,
        tools: JSONArray?,
        onDelta: (String) -> Unit,
        cancelled: () -> Boolean,
    ): StreamResult = withContext(Dispatchers.IO) {
        val payload = JSONObject()
            .put("model", model)
            .put("messages", messages)
            .put("stream", true)
            .put("max_tokens", 4096)
            .put("stream_options", JSONObject().put("include_usage", true))
        if (tools != null && tools.length() > 0) payload.put("tools", tools)
        val builder = authed(
            Request.Builder()
                .url(url("/api/gateway/chat"))
                .post(payload.toString().toRequestBody(jsonType))
                .header("Accept", "text/event-stream"),
        )
        client.newCall(builder.build()).execute().use { res ->
            if (!res.isSuccessful) {
                val text = res.body?.string().orEmpty()
                throw parseError(res, text)
            }
            val contentType = res.header("Content-Type").orEmpty()
            val source = res.body?.source() ?: throw ApiException(502, "เกตเวย์ไม่ได้ส่งข้อมูลกลับมา")
            if (contentType.contains("application/json") && !contentType.contains("event-stream")) {
                val text = source.readUtf8()
                return@use SseParser().ingestNonStreaming(text, onDelta)
            }
            val parser = SseParser()
            var sawSse = false
            val raw = StringBuilder()
            while (!source.exhausted()) {
                if (cancelled()) throw ApiException(499, "หยุดแล้ว")
                val line = source.readUtf8Line() ?: break
                raw.append(line).append('\n')
                if (line.trim().startsWith("data:")) sawSse = true
                parser.onLine(line, onDelta)
            }
            if (!sawSse && raw.toString().trim().startsWith("{")) {
                return@use SseParser().ingestNonStreaming(raw.toString(), onDelta)
            }
            parser.result()
        }
    }

    suspend fun webSearch(query: String, limit: Int? = null): JSONObject {
        val body = JSONObject().put("query", query)
        if (limit != null) body.put("limit", limit)
        return request("/api/web/search", "POST", body)
    }

    suspend fun webFetch(target: String, maxChars: Int? = null): JSONObject {
        val body = JSONObject().put("url", target)
        if (maxChars != null) body.put("maxChars", maxChars)
        return request("/api/web/fetch", "POST", body)
    }

    suspend fun reverseGeocode(lat: Double, lng: Double): JSONObject =
        request("/api/geocode/reverse?lat=${java.net.URLEncoder.encode(lat.toString(), "UTF-8")}&lng=${java.net.URLEncoder.encode(lng.toString(), "UTF-8")}")

    suspend fun getFile(id: String): JSONObject {
        val obj = request("/api/files/${java.net.URLEncoder.encode(id, "UTF-8")}")
        return obj.optJSONObject("file") ?: obj
    }

    suspend fun createMemory(text: String, category: String? = null, source: String = "auto"): JSONObject {
        val body = JSONObject().put("text", text).put("source", source)
        if (!category.isNullOrBlank()) body.put("category", category)
        return request("/api/memories", "POST", body)
    }

    suspend fun updateMemory(id: String, text: String? = null, enabled: Boolean? = null): JSONObject {
        val body = JSONObject()
        if (text != null) body.put("text", text)
        if (enabled != null) body.put("enabled", enabled)
        return request("/api/memories/${java.net.URLEncoder.encode(id, "UTF-8")}", "PUT", body)
    }

    suspend fun listVault(): List<VaultItem> {
        val arr = request("/api/vault").optJSONArray("items") ?: JSONArray()
        return (0 until arr.length()).map { i ->
            val v = arr.getJSONObject(i)
            VaultItem(v.optString("id"), v.optString("kind"), v.optString("label"), v.optString("hint"))
        }
    }

    suspend fun createVault(kind: String, label: String, payload: JSONObject): VaultItem {
        val obj = request("/api/vault", "POST", JSONObject().put("kind", kind).put("label", label).put("payload", payload))
        val item = obj.optJSONObject("item") ?: obj
        return VaultItem(item.optString("id"), item.optString("kind"), item.optString("label"), item.optString("hint"))
    }

    suspend fun deleteVault(id: String) {
        request("/api/vault/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listDrafts(): JSONArray =
        request("/api/drafts").optJSONArray("drafts") ?: JSONArray()

    suspend fun sendDraft(id: String): JSONObject =
        request("/api/drafts/${java.net.URLEncoder.encode(id, "UTF-8")}/send", "POST", JSONObject())

    suspend fun discardDraft(id: String): JSONObject =
        request("/api/drafts/${java.net.URLEncoder.encode(id, "UTF-8")}/discard", "POST", JSONObject())

    suspend fun createConnector(payload: JSONObject): JSONObject =
        request("/api/connectors", "POST", payload)

    suspend fun updateConnector(id: String, payload: JSONObject): JSONObject =
        request("/api/connectors/${java.net.URLEncoder.encode(id, "UTF-8")}", "PUT", payload)

    suspend fun deleteConnector(id: String) {
        request("/api/connectors/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun cancelJob(id: String): JSONObject =
        request("/api/jobs/${java.net.URLEncoder.encode(id, "UTF-8")}/cancel", "POST", JSONObject())

    suspend fun deleteJob(id: String) {
        request("/api/jobs/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listArtifactItems(): List<ArtifactItem> {
        val arr = listArtifacts()
        return (0 until arr.length()).map { i ->
            val a = arr.getJSONObject(i)
            ArtifactItem(a.optString("id"), a.optString("title"), a.optString("url"), a.optLong("expires_at"))
        }
    }

    suspend fun clearSessions() {
        request("/api/sessions", "DELETE")
    }

    suspend fun listRoutines(): JSONArray =
        request("/api/routines").optJSONArray("routines") ?: JSONArray()

    suspend fun createRoutine(payload: JSONObject): JSONObject =
        request("/api/routines", "POST", payload)

    suspend fun updateRoutine(id: String, payload: JSONObject): JSONObject =
        request("/api/routines/${java.net.URLEncoder.encode(id, "UTF-8")}", "PUT", payload)

    suspend fun deleteRoutine(id: String) {
        request("/api/routines/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listSkills(): JSONArray =
        request("/api/skills").optJSONArray("skills") ?: JSONArray()

    suspend fun createSkill(payload: JSONObject): JSONObject =
        request("/api/skills", "POST", payload)

    suspend fun updateSkill(id: String, payload: JSONObject): JSONObject =
        request("/api/skills/${java.net.URLEncoder.encode(id, "UTF-8")}", "PUT", payload)

    suspend fun deleteSkill(id: String) {
        request("/api/skills/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun listJobs(): JSONArray =
        request("/api/jobs").optJSONArray("jobs") ?: JSONArray()

    suspend fun createJob(payload: JSONObject): JSONObject =
        request("/api/jobs", "POST", payload)

    suspend fun listConnectors(): JSONArray =
        request("/api/connectors").optJSONArray("connectors") ?: JSONArray()

    suspend fun createDraft(payload: JSONObject): JSONObject =
        request("/api/drafts", "POST", payload)

    suspend fun listArtifacts(): JSONArray =
        request("/api/artifacts").optJSONArray("artifacts") ?: JSONArray()

    suspend fun createArtifact(title: String, html: String): JSONObject {
        val obj = request("/api/artifacts", "POST", JSONObject().put("title", title).put("html", html))
        return obj.optJSONObject("artifact") ?: obj
    }

    suspend fun deleteArtifact(id: String) {
        request("/api/artifacts/${java.net.URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    suspend fun compute(action: String, body: JSONObject? = null): JSONObject {
        val path = "/api/compute/$action"
        return if (action == "status") request(path) else request(path, "POST", body ?: JSONObject())
    }

    companion object {
        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(10, TimeUnit.MINUTES)
            .writeTimeout(60, TimeUnit.SECONDS)
            .build()

        fun forTests(baseUrl: String, token: String = "test-token", client: OkHttpClient = defaultClient()) =
            SydearApi({ baseUrl }, { token }, client)
    }

    private fun sessionFrom(obj: JSONObject, includeMessages: Boolean): ChatSession {
        val messages = mutableListOf<ChatMessage>()
        if (includeMessages) {
            val arr = obj.optJSONArray("messages") ?: JSONArray()
            for (i in 0 until arr.length()) {
                val m = arr.optJSONObject(i) ?: continue
                messages += ChatMessage(
                    role = m.optString("role"),
                    content = when (val c = m.opt("content")) {
                        is String -> c
                        else -> c?.toString().orEmpty()
                    },
                    toolCallId = m.optString("tool_call_id").ifBlank { null },
                    name = m.optString("name").ifBlank { null },
                    toolCallsJson = m.optJSONArray("tool_calls")?.toString(),
                )
            }
        }
        return ChatSession(
            id = obj.optString("id"),
            title = obj.optString("title", "แชทใหม่"),
            messages = messages,
            updatedAt = obj.optLong("updatedAt"),
        )
    }

    private fun fileFrom(obj: JSONObject) = FileItem(
        id = obj.optString("id"),
        name = obj.optString("name"),
        sizeBytes = obj.optLong("size_bytes"),
        expiresAt = obj.optLong("expires_at"),
        downloadUrl = obj.optString("download_url"),
    )
}
