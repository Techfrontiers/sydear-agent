package space.sydear.agent.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import space.sydear.agent.BuildConfig

class AppUpdaterTest {
    @Test
    fun parsesUpdateFeed() {
        val info = AppUpdater.parseUpdateJson(
            """{"versionCode":9999,"versionName":"9.9.9","apkUrl":"https://agent.sydear.space/app/sydear-agent.apk","notes":"ใหม่","sha256":"abc"}""",
        )
        assertEquals(9999, info.versionCode)
        assertEquals("9.9.9", info.versionName)
        assertTrue(info.isNewer)
    }

    @Test
    fun sameVersionIsNotNewer() {
        val info = AppUpdater.parseUpdateJson(
            """{"versionCode":${BuildConfig.VERSION_CODE},"versionName":"x","apkUrl":"https://a/b.apk"}""",
        )
        assertFalse(info.isNewer)
    }
}
