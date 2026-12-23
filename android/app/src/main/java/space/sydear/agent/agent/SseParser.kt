package space.sydear.agent.agent

import org.json.JSONArray
import org.json.JSONObject

data class StreamResult(
    val content: String,
    val toolCalls: List<AssembledToolCall>,
    val promptTokens: Int,
    val completionTokens: Int,
    val totalTokens: Int,
    val finishReason: String?,
)

data class AssembledToolCall(
    val id: String,
    val name: String,
    val arguments: String,
)

class SseParser {
    private val toolCalls = linkedMapOf<Int, AssembledToolCallBuilder>()
    private var content = StringBuilder()
    private var promptTokens = 0
    private var completionTokens = 0
    private var totalTokens = 0
    private var finishReason: String? = null
    private var complete = false

    fun onLine(line: String, onDelta: (String) -> Unit) {
        val trimmed = line.trim()
        if (trimmed.isEmpty() || trimmed.startsWith(":")) return
        if (!trimmed.startsWith("data:")) {
            if (trimmed.startsWith("{")) ingestPayload(trimmed, onDelta)
            return
        }
        val data = trimmed.removePrefix("data:").trim()
        if (data.isEmpty()) return
        if (data == "[DONE]") {
            complete = true
            return
        }
        ingestPayload(data, onDelta)
    }

    fun ingestNonStreaming(body: String, onDelta: (String) -> Unit = {}): StreamResult {
        val obj = JSONObject(body)
        if (obj.has("error") && !obj.isNull("error")) {
            throw IllegalStateException("เกตเวย์ส่งข้อผิดพลาด")
        }
        val choice = obj.optJSONArray("choices")?.optJSONObject(0)
        val message = choice?.optJSONObject("message") ?: obj.optJSONObject("message")
        val text = jsonText(message, "content").ifBlank { jsonText(obj, "content") }
        if (text.isNotBlank()) {
            content.append(text)
            onDelta(text)
        }
        ingestToolCalls(message?.optJSONArray("tool_calls") ?: choice?.optJSONArray("tool_calls"))
        ingestLegacyFunctionCall(message?.optJSONObject("function_call") ?: choice?.optJSONObject("function_call"))
        obj.optJSONObject("usage")?.let { readUsage(it) }
        val reason = jsonText(choice, "finish_reason")
        if (reason.isNotBlank()) finishReason = reason
        complete = true
        return result()
    }

    fun result(): StreamResult {
        val assembled = assembledCalls()
        if (!complete && content.isEmpty() && assembled.isEmpty()) {
            throw IllegalStateException("สตรีมขาดก่อนจบ")
        }
        if (!complete && assembled.isEmpty()) {
            throw IllegalStateException("สตรีมขาดก่อนจบ")
        }
        if (!complete && assembled.any { it.name.isBlank() }) {
            throw IllegalStateException("สตรีมขาดก่อนจบ")
        }
        return StreamResult(
            content = content.toString(),
            toolCalls = assembled,
            promptTokens = promptTokens,
            completionTokens = completionTokens,
            totalTokens = if (totalTokens > 0) totalTokens else promptTokens + completionTokens,
            finishReason = finishReason,
        )
    }

    private fun ingestPayload(data: String, onDelta: (String) -> Unit) {
        val chunk = JSONObject(data)
        if (chunk.has("error") && !chunk.isNull("error")) {
            throw IllegalStateException("เกตเวย์ส่งข้อผิดพลาดระหว่างสตรีม")
        }
        val choice = chunk.optJSONArray("choices")?.optJSONObject(0)
        val reason = jsonText(choice, "finish_reason")
        if (reason.isNotBlank()) {
            if (reason !in setOf("stop", "tool_calls", "length", "function_call")) {
                throw IllegalStateException("คำตอบไม่สมบูรณ์")
            }
            complete = true
            finishReason = reason
        }
        chunk.optJSONObject("usage")?.let { readUsage(it) }
        val delta = choice?.optJSONObject("delta")
        val message = choice?.optJSONObject("message")
        val piece = jsonText(delta, "content").ifBlank { jsonText(message, "content") }
        if (piece.isNotEmpty()) {
            content.append(piece)
            onDelta(piece)
        }
        val deltaCalls = delta?.optJSONArray("tool_calls")
        if (deltaCalls != null) ingestToolCalls(deltaCalls)
        else ingestToolCalls(message?.optJSONArray("tool_calls") ?: chunk.optJSONArray("tool_calls"))
        if (delta?.optJSONObject("function_call") != null) ingestLegacyFunctionCall(delta.optJSONObject("function_call"))
        else ingestLegacyFunctionCall(message?.optJSONObject("function_call"))
    }

    private fun ingestToolCalls(calls: JSONArray?) {
        if (calls == null) return
        for (i in 0 until calls.length()) {
            val tc = calls.optJSONObject(i) ?: continue
            val index = if (tc.has("index") && !tc.isNull("index")) tc.optInt("index", i) else i
            val builder = toolCalls.getOrPut(index) { AssembledToolCallBuilder() }
            val id = jsonText(tc, "id")
            if (id.isNotBlank()) builder.id = id
            val fn = tc.optJSONObject("function")
            if (fn != null) {
                val name = jsonText(fn, "name")
                if (name.isNotBlank()) builder.mergeName(name)
                val args = jsonValueAsText(fn, "arguments")
                if (args.isNotEmpty()) builder.arguments.append(args)
            } else {
                val name = jsonText(tc, "name")
                if (name.isNotBlank()) builder.mergeName(name)
                val args = jsonValueAsText(tc, "arguments")
                if (args.isNotEmpty()) builder.arguments.append(args)
            }
        }
    }

    private fun ingestLegacyFunctionCall(fn: JSONObject?) {
        if (fn == null) return
        val builder = toolCalls.getOrPut(0) { AssembledToolCallBuilder() }
        val name = jsonText(fn, "name")
        if (name.isNotBlank()) builder.mergeName(name)
        val args = jsonValueAsText(fn, "arguments")
        if (args.isNotEmpty()) builder.arguments.append(args)
        if (builder.id.isBlank()) builder.id = "call_${builder.name.ifBlank { "function" }}"
    }

    private fun assembledCalls(): List<AssembledToolCall> =
        toolCalls.values.map { it.build() }.filter { it.name.isNotBlank() }

    private fun readUsage(usage: JSONObject) {
        promptTokens = usage.optInt("prompt_tokens", promptTokens)
        completionTokens = usage.optInt("completion_tokens", completionTokens)
        totalTokens = usage.optInt("total_tokens", promptTokens + completionTokens)
    }

    private class AssembledToolCallBuilder {
        var id: String = ""
        var name: String = ""
        val arguments = StringBuilder()
        fun mergeName(incoming: String) {
            name = when {
                name.isEmpty() -> incoming
                name == incoming -> name
                incoming.startsWith(name) -> incoming
                name.startsWith(incoming) -> name
                else -> name + incoming
            }
        }
        fun build() = AssembledToolCall(
            id = id.ifBlank { "call_${name.ifBlank { "tool" }}" },
            name = name,
            arguments = arguments.toString().ifBlank { "{}" },
        )
    }

    companion object {
        fun jsonText(obj: JSONObject?, key: String): String {
            if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
            val value = obj.opt(key) ?: return ""
            val text = value.toString()
            return if (text == "null") "" else text
        }

        fun jsonValueAsText(obj: JSONObject, key: String): String {
            if (!obj.has(key) || obj.isNull(key)) return ""
            return when (val value = obj.opt(key)) {
                null, JSONObject.NULL -> ""
                is String -> if (value == "null") "" else value
                is JSONObject, is JSONArray -> value.toString()
                else -> value.toString()
            }
        }
    }
}
