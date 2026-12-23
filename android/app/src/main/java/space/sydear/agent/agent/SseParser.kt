package space.sydear.agent.agent

import org.json.JSONObject

data class ToolCallDelta(
    val index: Int,
    val id: String = "",
    val name: String = "",
    val arguments: String = "",
)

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
        if (!trimmed.startsWith("data:")) return
        val data = trimmed.removePrefix("data:").trim()
        if (data.isEmpty()) return
        if (data == "[DONE]") {
            complete = true
            return
        }
        val chunk = JSONObject(data)
        if (chunk.has("error")) throw IllegalStateException("เกตเวย์ส่งข้อผิดพลาดระหว่างสตรีม")
        val choice = chunk.optJSONArray("choices")?.optJSONObject(0)
        val reason = choice?.optString("finish_reason").orEmpty()
        if (reason.isNotBlank() && reason != "null") {
            if (reason !in setOf("stop", "tool_calls", "length")) {
                throw IllegalStateException("คำตอบไม่สมบูรณ์")
            }
            complete = true
            finishReason = reason
        }
        chunk.optJSONObject("usage")?.let { usage ->
            promptTokens = usage.optInt("prompt_tokens", promptTokens)
            completionTokens = usage.optInt("completion_tokens", completionTokens)
            totalTokens = usage.optInt("total_tokens", promptTokens + completionTokens)
        }
        val delta = choice?.optJSONObject("delta") ?: return
        val piece = delta.optString("content")
        if (piece.isNotEmpty() && piece != "null") {
            content.append(piece)
            onDelta(piece)
        }
        val calls = delta.optJSONArray("tool_calls") ?: return
        for (i in 0 until calls.length()) {
            val tc = calls.optJSONObject(i) ?: continue
            val index = tc.optInt("index", i)
            val builder = toolCalls.getOrPut(index) { AssembledToolCallBuilder() }
            val id = tc.optString("id")
            if (id.isNotBlank() && id != "null") builder.id = id
            val fn = tc.optJSONObject("function")
            if (fn != null) {
                val name = fn.optString("name")
                if (name.isNotBlank() && name != "null") builder.name += name
                val args = fn.optString("arguments")
                if (args.isNotBlank() && args != "null") builder.arguments += args
            }
        }
    }

    fun result(): StreamResult {
        if (!complete && content.isEmpty() && toolCalls.isEmpty()) {
            throw IllegalStateException("สตรีมขาดก่อนจบ")
        }
        return StreamResult(
            content = content.toString(),
            toolCalls = toolCalls.values.map { it.build() },
            promptTokens = promptTokens,
            completionTokens = completionTokens,
            totalTokens = if (totalTokens > 0) totalTokens else promptTokens + completionTokens,
            finishReason = finishReason,
        )
    }

    private class AssembledToolCallBuilder {
        var id: String = ""
        var name: String = ""
        var arguments: String = ""
        fun build() = AssembledToolCall(id.ifBlank { "call_${name}" }, name, arguments)
    }
}
