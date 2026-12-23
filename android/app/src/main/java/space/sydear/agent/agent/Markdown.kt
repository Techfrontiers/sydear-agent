package space.sydear.agent.agent

sealed class MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock()
    data class Paragraph(val text: String) : MdBlock()
    data class Bullet(val items: List<String>) : MdBlock()
    data class Numbered(val items: List<String>) : MdBlock()
    data class Code(val language: String, val code: String) : MdBlock()
}

object MarkdownParser {
    private val artifact = Regex("""https://808989\.xyz/p/[A-Za-z0-9_-]+""")
    private val url = Regex("""https?://[^\s)]+""")

    fun parse(source: String): List<MdBlock> {
        val lines = source.replace("\r\n", "\n").split('\n')
        val out = mutableListOf<MdBlock>()
        var i = 0
        val para = StringBuilder()
        fun flushPara() {
            if (para.isNotBlank()) out += MdBlock.Paragraph(para.toString().trim())
            para.clear()
        }
        while (i < lines.size) {
            val line = lines[i]
            if (line.trimStart().startsWith("```")) {
                flushPara()
                val lang = line.trim().removePrefix("```").trim()
                val code = StringBuilder()
                i++
                while (i < lines.size && !lines[i].trimStart().startsWith("```")) {
                    if (code.isNotEmpty()) code.append('\n')
                    code.append(lines[i])
                    i++
                }
                out += MdBlock.Code(lang, code.toString())
                i++
                continue
            }
            val heading = Regex("^(#{1,3})\\s+(.*)$").find(line)
            if (heading != null) {
                flushPara()
                out += MdBlock.Heading(heading.groupValues[1].length, heading.groupValues[2].trim())
                i++
                continue
            }
            if (line.matches(Regex("^\\s*[-*]\\s+.*"))) {
                flushPara()
                val items = mutableListOf<String>()
                while (i < lines.size && lines[i].matches(Regex("^\\s*[-*]\\s+.*"))) {
                    items += lines[i].replace(Regex("^\\s*[-*]\\s+"), "")
                    i++
                }
                out += MdBlock.Bullet(items)
                continue
            }
            if (line.matches(Regex("^\\s*\\d+\\.\\s+.*"))) {
                flushPara()
                val items = mutableListOf<String>()
                while (i < lines.size && lines[i].matches(Regex("^\\s*\\d+\\.\\s+.*"))) {
                    items += lines[i].replace(Regex("^\\s*\\d+\\.\\s+"), "")
                    i++
                }
                out += MdBlock.Numbered(items)
                continue
            }
            if (line.isBlank()) {
                flushPara()
                i++
                continue
            }
            if (para.isNotEmpty()) para.append('\n')
            para.append(line)
            i++
        }
        flushPara()
        return out
    }

    fun findLinks(text: String): List<String> = url.findAll(text).map { it.value.trimEnd('.', ',', ';') }.toList()

    fun isArtifactUrl(value: String): Boolean = artifact.containsMatchIn(value)
}

object TtlFormat {
    fun remaining(expiresAtMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        val left = expiresAtMs - nowMs
        if (left <= 0) return "หมดอายุแล้ว"
        val totalSec = left / 1000
        val min = totalSec / 60
        val sec = totalSec % 60
        return if (min >= 60) {
            val hr = min / 60
            "เหลืออีก ${hr} ชั่วโมง ${min % 60} นาที"
        } else {
            "เหลืออีก ${min} นาที ${sec} วินาที"
        }
    }
}
