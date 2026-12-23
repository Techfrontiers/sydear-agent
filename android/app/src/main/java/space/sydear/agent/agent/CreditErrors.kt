package space.sydear.agent.agent

object CreditErrors {
    const val TOPUP_URL = "https://sydear.space/console/"
    const val TOPUP_LABEL = "เติมเครดิตที่ SYDEAR Console"
    const val RESUME_LABEL = "ทำต่อจากจุดเดิม"
    const val CREDIT_GENERAL =
        "เครดิตคงเหลือไม่เพียงพอสำหรับการใช้งาน กรุณาเติมเครดิตที่ SYDEAR Console"
    const val CREDIT_DEBT = "เครดิตคงเหลือไม่เพียงพอ (ถึงเพดานใช้งานแล้ว)"
    const val RATE_LIMIT = "เรียกถี่เกินเพดาน รอสักครู่แล้วลองใหม่"

    private val creditOrDebt =
        Regex("insufficient[_ -]?credits|debt|credit|balance|\\bspu\\b|quota[_ -]?exceeded|เครดิต|ยอดคงเหลือ|เพดานหนี้", RegexOption.IGNORE_CASE)
    private val rateLimit =
        Regex("rate[_ -]?limit|too[_ -]?many[_ -]?requests|per[_ -]?minute|\\brpm\\b|\\btpm\\b|retry[_ -]?after", RegexOption.IGNORE_CASE)

    data class Classified(
        val creditCap: Boolean,
        val rateLimited: Boolean,
        val message: String,
    )

    fun classify(status: Int, detail: String, code: String? = null): Classified {
        val text = detail.ifBlank { code.orEmpty() }
        val explicit = code == "insufficient_credits" || text.contains("insufficient_credits", ignoreCase = true)
        if (status == 402 || explicit) {
            return Classified(true, false, if (status == 429) CREDIT_DEBT else CREDIT_GENERAL)
        }
        if (status == 429 && creditOrDebt.containsMatchIn(text) && !rateLimit.containsMatchIn(text)) {
            return Classified(true, false, CREDIT_DEBT)
        }
        if (status == 429 || code == "rate_limit") {
            return Classified(false, true, RATE_LIMIT)
        }
        return Classified(false, false, detail.ifBlank { "เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง" })
    }
}
