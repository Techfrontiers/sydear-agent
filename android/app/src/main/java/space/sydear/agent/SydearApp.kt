package space.sydear.agent

import android.app.Application
import space.sydear.agent.data.SecureStore
import space.sydear.agent.data.SydearApi

class SydearApp : Application() {
    lateinit var store: SecureStore
        private set
    lateinit var api: SydearApi
        private set

    override fun onCreate() {
        super.onCreate()
        store = SecureStore(this)
        api = SydearApi(store)
    }
}
