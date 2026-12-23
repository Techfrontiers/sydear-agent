package space.sydear.agent

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import space.sydear.agent.agent.AgentEngine
import space.sydear.agent.agent.CreditErrors
import space.sydear.agent.agent.MarkdownParser
import space.sydear.agent.agent.MdBlock
import space.sydear.agent.agent.Pkce
import space.sydear.agent.agent.SseParser
import space.sydear.agent.agent.ToolCatalog
import space.sydear.agent.agent.TtlFormat
import space.sydear.agent.data.ChatMessage
import space.sydear.agent.data.IdentityInfo
import space.sydear.agent.data.SydearApi
import space.sydear.agent.device.DeviceBridge
import space.sydear.agent.device.DeviceCapability
import space.sydear.agent.device.DevicePermissionStatus
import space.sydear.agent.device.NotificationRingBuffer
import space.sydear.agent.device.CapturedNotification
import space.sydear.agent.device.missingPermissionMessage
import space.sydear.agent.device.requiredCapability
import space.sydear.agent.agent.resolveDarkTheme

class AgentLogicTest {
    @Test
    fun pkceChallengeIsStableAndUrlSafe() {
        val verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"
        val challenge = Pkce.challengeS256(verifier)
        assertEquals(challenge, Pkce.challengeS256(verifier))
        assertFalse(challenge.contains("+") || challenge.contains("/") || challenge.contains("="))
        assertTrue(Pkce.newVerifier().length >= 43)
    }

    @Test
    fun markdownParsesHeadingsListsAndFencedCode() {
        val blocks = MarkdownParser.parse(
            """
            # หัวข้อ
            ย่อหน้า **หนา**
            - รายการหนึ่ง
            - รายการสอง
            ```kotlin
            val x = 1
            ```
            """.trimIndent(),
        )
        assertTrue(blocks[0] is MdBlock.Heading)
        assertTrue(blocks.any { it is MdBlock.Bullet })
        val code = blocks.filterIsInstance<MdBlock.Code>().single()
        assertEquals("kotlin", code.language)
        assertEquals("val x = 1", code.code)
        assertTrue(MarkdownParser.isArtifactUrl("ดูที่ https://808989.xyz/p/abcd1234"))
    }

    @Test
    fun sseParserAssemblesDeltasAndUsage() {
        val parser = SseParser()
        val seen = StringBuilder()
        parser.onLine("""data: {"choices":[{"delta":{"content":"สวัส"}}]}""") { seen.append(it) }
        parser.onLine("""data: {"choices":[{"delta":{"content":"ดี"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}""") { seen.append(it) }
        parser.onLine("data: [DONE]") { }
        val result = parser.result()
        assertEquals("สวัสดี", result.content)
        assertEquals("สวัสดี", seen.toString())
        assertEquals(5, result.totalTokens)
    }

    @Test
    fun sseParserReassemblesChunkedToolCalls() {
        val parser = SseParser()
        parser.onLine("""data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"web_search","arguments":""}}]}}]}""") { }
        parser.onLine("""data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"query\":"}}]}}]}""") { }
        parser.onLine("""data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"อากาศ\"}"}}]}}]}""") { }
        parser.onLine("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""") { }
        parser.onLine("data: [DONE]") { }
        val result = parser.result()
        assertEquals(1, result.toolCalls.size)
        assertEquals("call_1", result.toolCalls[0].id)
        assertEquals("web_search", result.toolCalls[0].name)
        assertEquals("{\"query\":\"อากาศ\"}", result.toolCalls[0].arguments)
    }

    @Test
    fun sseParserReadsNonStreamingToolCalls() {
        val parser = SseParser()
        val result = parser.ingestNonStreaming(
            """{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_9","type":"function","function":{"name":"account_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}""",
        )
        assertEquals("account_status", result.toolCalls.single().name)
        assertEquals("call_9", result.toolCalls.single().id)
    }

    @Test
    fun creditCapIsDistinctFromRateLimit() {
        val credit = CreditErrors.classify(402, "insufficient credits")
        assertTrue(credit.creditCap)
        assertFalse(credit.rateLimited)
        val debt = CreditErrors.classify(429, "credit debt cap reached")
        assertTrue(debt.creditCap)
        val rate = CreditErrors.classify(429, "rate_limit exceeded")
        assertTrue(rate.rateLimited)
        assertFalse(rate.creditCap)
    }

    @Test
    fun themeModeResolvesLightDarkAndSystem() {
        assertFalse(resolveDarkTheme("light", true))
        assertTrue(resolveDarkTheme("dark", false))
        assertTrue(resolveDarkTheme("system", true))
        assertFalse(resolveDarkTheme("system", false))
    }

    @Test
    fun ttlCountdownUsesThaiCopy() {
        val now = 1_000_000L
        assertEquals("หมดอายุแล้ว", TtlFormat.remaining(now - 1, now))
        assertTrue(TtlFormat.remaining(now + 90_000, now).contains("นาที"))
    }

    @Test
    fun toolSchemasIncludeCoreAndDeviceTools() {
        val names = ToolCatalog.allSpecs().map { it.name }.toSet()
        listOf(
            "web_search", "web_fetch", "file_write", "artifact_publish", "identity_update",
            "routine_create", "skill_save", "job_start", "memory_save", "get_location",
            "device_status", "device_calendar_list", "device_calendar_create",
            "device_notifications_read", "device_notify", "device_files_list",
            "device_files_read", "device_files_write", "compute_exec", "connector_draft",
        ).forEach { assertTrue(it, names.contains(it)) }
        val weather = ToolCatalog.selectForContext("วันนี้อากาศเป็นอย่างไร")
        val weatherNames = schemaNames(weather)
        assertTrue(weatherNames.contains("get_location"))
        assertTrue(weatherNames.contains("web_search"))
        val plain = schemaNames(ToolCatalog.selectForContext("สวัสดี"))
        assertTrue(plain.contains("web_search"))
        assertFalse(plain.contains("device_calendar_create"))
    }

    @Test
    fun deviceToolsRequireApprovalAndPermissionGates() {
        assertTrue(ToolCatalog.needsApproval("device_calendar_create"))
        assertTrue(ToolCatalog.needsApproval("device_notifications_read"))
        assertTrue(ToolCatalog.needsApproval("get_location"))
        assertFalse(ToolCatalog.needsApproval("device_status"))
        assertEquals(DeviceCapability.LOCATION, requiredCapability("get_location"))
        assertEquals(DeviceCapability.CALENDAR_WRITE, requiredCapability("device_calendar_create"))
        assertTrue(missingPermissionMessage(DeviceCapability.LOCATION).contains("ตั้งค่า"))
        val copy = ToolCatalog.permissionCopy("device_files_write")
        assertTrue(copy.title.contains("อนุญาต"))
        assertEquals("device:device_files_write", copy.scope)
    }

    @Test
    fun notificationRingBufferKeepsLatestFifty() {
        val buffer = NotificationRingBuffer(50)
        repeat(55) { i ->
            buffer.add(CapturedNotification("pkg", "แอป", "หัวข้อ $i", "ข้อความ", i.toLong()))
        }
        assertEquals(50, buffer.size())
        assertEquals("หัวข้อ 54", buffer.snapshot(1).single().title)
    }

    @Test
    fun gatewayChatRequestIncludesToolsArray() {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"รับทราบ\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"),
            )
            val api = SydearApi.forTests(server.url("/").toString().trimEnd('/'))
            runBlocking {
                api.streamChat("glm-5.3-flash", JSONArray().put(JSONObject().put("role", "user").put("content", "สวัสดี")), ToolCatalog.schemas(), {}, { false })
            }
            val recorded = server.takeRequest()
            val body = JSONObject(recorded.body.readUtf8())
            assertTrue(body.has("tools"))
            assertTrue(body.getJSONArray("tools").length() > 0)
            val names = schemaNames(body.getJSONArray("tools"))
            assertTrue(names.contains("web_search"))
            assertTrue(names.contains("device_status"))
        }
    }

    @Test
    fun multiStepToolLoopApprovesExecutesAndReturnsFinalAnswer() {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody(
                        """
                        data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_clock","type":"function","function":{"name":"local_clock","arguments":""}}]}}]}
                        
                        data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}
                        
                        data: [DONE]
                        
                        """.trimIndent(),
                    ),
            )
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"ขณะนี้เวลา 09:00 น.\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":8,\"total_tokens\":28}}\n\ndata: [DONE]\n\n"),
            )
            val api = SydearApi.forTests(server.url("/").toString().trimEnd('/'))
            val history = mutableListOf<ChatMessage>()
            val statuses = mutableListOf<String>()
            val engine = AgentEngine(api, approve = { true }, device = FakeDeviceBridge())
            val usage = runBlocking {
                engine.runTurn(
                    history = history,
                    userText = "ตอนนี้กี่โมง",
                    model = "glm-5.3-flash",
                    identity = IdentityInfo("SYDEAR Agent", ""),
                    turnBudgetTokens = 30000,
                    resume = false,
                    onStatus = { statuses += it },
                    onAssistantDelta = {},
                    onUsage = {},
                    cancelled = { false },
                )
            }
            assertEquals(2, usage.rounds)
            assertTrue(history.any { it.role == "assistant" && !it.toolCallsJson.isNullOrBlank() })
            assertTrue(history.any { it.role == "tool" && it.toolCallId == "call_clock" && it.content.contains("เวลาปัจจุบัน") })
            assertEquals("ขณะนี้เวลา 09:00 น.", history.last().content)
            assertTrue(statuses.any { it.contains("เวลา") })
            val first = JSONObject(server.takeRequest().body.readUtf8())
            assertTrue(first.getJSONArray("tools").length() > 0)
            val second = JSONObject(server.takeRequest().body.readUtf8())
            val roles = (0 until second.getJSONArray("messages").length()).map { second.getJSONArray("messages").getJSONObject(it).getString("role") }
            assertTrue(roles.contains("tool"))
            assertTrue(roles.contains("assistant"))
        }
    }

    @Test
    fun deniedDevicePermissionReturnsThaiInstructionWithoutExecuting() {
        MockWebServer().use { server ->
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_loc\",\"function\":{\"name\":\"get_location\",\"arguments\":\"{}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\ndata: [DONE]\n\n",
                    ),
            )
            server.enqueue(
                MockResponse()
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: {\"choices\":[{\"delta\":{\"content\":\"กรุณาพิมพ์ชื่อพื้นที่แทน\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"),
            )
            val api = SydearApi.forTests(server.url("/").toString().trimEnd('/'))
            val history = mutableListOf<ChatMessage>()
            val engine = AgentEngine(api, approve = { true }, device = FakeDeviceBridge(grant = false))
            runBlocking {
                engine.runTurn(
                    history = history,
                    userText = "ตอนนี้อยู่ที่ไหน",
                    model = "glm-5.3-flash",
                    identity = IdentityInfo("SYDEAR Agent", ""),
                    turnBudgetTokens = 0,
                    resume = false,
                    onStatus = {},
                    onAssistantDelta = {},
                    onUsage = {},
                    cancelled = { false },
                )
            }
            val tool = history.first { it.role == "tool" }
            assertTrue(tool.content.contains("สิทธิ์ตำแหน่ง") || tool.content.contains("ตั้งค่า"))
        }
    }

    private fun schemaNames(tools: JSONArray): Set<String> {
        val names = mutableSetOf<String>()
        for (i in 0 until tools.length()) {
            names += tools.getJSONObject(i).getJSONObject("function").getString("name")
        }
        return names
    }
}

private class FakeDeviceBridge(private val grant: Boolean = true) : DeviceBridge {
    override fun statuses(): List<DevicePermissionStatus> = emptyList()
    override fun isGranted(capability: DeviceCapability) = grant
    override suspend fun ensure(capability: DeviceCapability) = grant
    override suspend fun getLocation(highAccuracy: Boolean) = JSONObject().put("ok", true).put("lat", 13.75).put("lng", 100.5)
    override suspend fun calendarList(days: Int, limit: Int) = JSONObject().put("ok", true)
    override suspend fun calendarCreate(title: String, start: String, end: String?, description: String?, location: String?) = JSONObject().put("ok", true)
    override fun notificationsRead(limit: Int) = JSONObject().put("ok", true)
    override fun notify(title: String, body: String) = JSONObject().put("ok", true)
    override suspend fun filesList(path: String) = JSONObject().put("ok", true)
    override suspend fun filesRead(path: String) = JSONObject().put("ok", true)
    override suspend fun filesWrite(path: String, content: String) = JSONObject().put("ok", true)
    override fun deviceStatus() = JSONObject().put("ok", true).put("battery_percent", 80)
}
