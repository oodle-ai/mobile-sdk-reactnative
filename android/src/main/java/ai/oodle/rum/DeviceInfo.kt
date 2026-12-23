package ai.oodle.rum

import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.LocaleList
import android.os.Process
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.TimeZone

object DeviceInfo {
  fun collect(context: Context): JSONObject {
    val metrics = context.resources.displayMetrics
    val config = context.resources.configuration
    val json = JSONObject()
    json.put("brand", Build.MANUFACTURER.replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.ROOT) else it.toString() })
    json.put("model", Build.MODEL)
    json.put("osName", "Android")
    json.put("osVersion", Build.VERSION.RELEASE ?: "")
    json.put("bundleId", context.packageName)
    try {
      val info =
        if (Build.VERSION.SDK_INT >= 33) {
          context.packageManager.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(0))
        } else {
          @Suppress("DEPRECATION")
          context.packageManager.getPackageInfo(context.packageName, 0)
        }
      json.put("appVersion", info.versionName ?: "")
      val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else @Suppress("DEPRECATION") info.versionCode.toLong()
      json.put("appBuild", code.toString())
    } catch (_: Exception) {
      json.put("appVersion", "")
      json.put("appBuild", "")
    }
    json.put("deviceType", if (config.smallestScreenWidthDp >= 600) "tablet" else "mobile")
    json.put("screenWidth", metrics.widthPixels / metrics.density)
    json.put("screenHeight", metrics.heightPixels / metrics.density)
    json.put("scale", metrics.density.toDouble())
    json.put("locale", Locale.getDefault().toLanguageTag())
    json.put("processStartMs", processStartMs())
    safely { putHardware(context, json) }
    return json
  }

  private fun putHardware(context: Context, json: JSONObject) {
    json.put("arch", arch())
    json.put("cpuCount", Runtime.getRuntime().availableProcessors())
    json.put("timeZone", TimeZone.getDefault().id)
    json.put("osBuild", Build.ID ?: "")
    val locales = LocaleList.getDefault()
    val tags = JSONArray()
    for (i in 0 until locales.size()) tags.put(locales[i].toLanguageTag())
    json.put("locales", tags)
    val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return
    json.put("lowRam", am.isLowRamDevice)
    json.put("totalMemoryBytes", ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }.totalMem)
  }

  /** `host.arch` of OpenTelemetry, for the ABI that this process runs. */
  private fun arch(): String {
    val abis = if (Process.is64Bit()) Build.SUPPORTED_64_BIT_ABIS else Build.SUPPORTED_32_BIT_ABIS
    val abi = abis.firstOrNull() ?: return ""
    return when {
      abi.startsWith("arm64") -> "arm64"
      abi.startsWith("armeabi") -> "arm32"
      abi == "x86_64" -> "amd64"
      else -> abi
    }
  }

  /** Wall clock time the process started. */
  fun processStartMs(): Long {
    val sinceStart = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
    return System.currentTimeMillis() - sinceStart
  }
}
