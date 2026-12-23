package space.sydear.agent.data

data class MeResponse(
    val authenticated: Boolean,
    val userId: String = "",
    val email: String = "",
    val displayName: String = "",
    val creditBalance: Double? = null,
    val loginUrl: String = "https://portal.sydear.space",
)

data class ChatSession(
    val id: String,
    val title: String,
    val messages: List<ChatMessage>,
    val updatedAt: Long = 0,
)

data class ChatMessage(
    val role: String,
    val content: String,
    val toolCallId: String? = null,
    val name: String? = null,
    val toolCallsJson: String? = null,
)

data class MemoryItem(
    val id: String,
    val text: String,
    val category: String = "",
    val enabled: Boolean = true,
    val source: String = "",
)

data class FileItem(
    val id: String,
    val name: String,
    val sizeBytes: Long,
    val expiresAt: Long,
    val downloadUrl: String,
)

data class NotificationItem(
    val id: String,
    val title: String,
    val body: String,
    val readAt: Long?,
    val createdAt: Long,
)

data class IdentityInfo(
    val agentName: String,
    val agentPersona: String,
)

data class SettingsInfo(
    val model: String,
    val turnBudgetTokens: Int,
)

data class AccountStatus(
    val email: String,
    val creditBalanceSpu: Double?,
    val approxThb: Double?,
    val consoleUrl: String,
)

class ApiException(
    val status: Int,
    override val message: String,
    val code: String? = null,
    val retryAfterMs: Long? = null,
) : Exception(message)
