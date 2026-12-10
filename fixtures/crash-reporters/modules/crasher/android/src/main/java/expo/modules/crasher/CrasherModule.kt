package expo.modules.crasher

import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CrasherModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("Crasher")
    Function("crash") { kind: String ->
      Handler(Looper.getMainLooper()).post {
        when (kind) {
          "jvm" -> throw IllegalStateException("Fixture JVM crash")
          "segv" -> Native.segv()
          "abort" -> Native.abortNow()
        }
      }
      Unit
    }
    Function("block") { ms: Int ->
      Handler(Looper.getMainLooper()).post { Thread.sleep(ms.toLong()) }
      Unit
    }
  }
}
