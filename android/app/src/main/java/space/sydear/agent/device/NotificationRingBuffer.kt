package space.sydear.agent.device

data class CapturedNotification(
    val packageName: String,
    val appLabel: String,
    val title: String,
    val text: String,
    val timestamp: Long,
)

class NotificationRingBuffer(private val maxItems: Int = 50) {
    private val items = ArrayDeque<CapturedNotification>()

    @Synchronized
    fun add(item: CapturedNotification) {
        items.addFirst(item)
        while (items.size > maxItems) items.removeLast()
    }

    @Synchronized
    fun snapshot(limit: Int = maxItems): List<CapturedNotification> {
        val n = limit.coerceIn(1, maxItems)
        return items.take(n)
    }

    @Synchronized
    fun size(): Int = items.size

    companion object {
        val shared = NotificationRingBuffer()
    }
}
