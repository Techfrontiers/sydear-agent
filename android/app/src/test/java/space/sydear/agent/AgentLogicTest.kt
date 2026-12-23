package space.sydear.agent

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import space.sydear.agent.agent.CreditErrors
import space.sydear.agent.agent.MarkdownParser
import space.sydear.agent.agent.MdBlock
import space.sydear.agent.agent.Pkce
import space.sydear.agent.agent.SseParser
import space.sydear.agent.agent.TtlFormat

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
    fun ttlCountdownUsesThaiCopy() {
        val now = 1_000_000L
        assertEquals("หมดอายุแล้ว", TtlFormat.remaining(now - 1, now))
        assertTrue(TtlFormat.remaining(now + 90_000, now).contains("นาที"))
    }
}
