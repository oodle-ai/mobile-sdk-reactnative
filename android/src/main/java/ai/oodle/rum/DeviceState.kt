package ai.oodle.rum

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.telephony.TelephonyManager
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The state of the device that changes while the app runs. Each value is a
 * call to a system process, so a thread of its own reads them, and JS gets
 * the last ones that it read.
 */
object DeviceState {
  /** The highest value of the brightness setting. */
  private const val MAX_BRIGHTNESS = 255.0

  @Volatile private var last = "{}"
  private val reading = AtomicBoolean(false)

  /** The last values, as JSON. Reads new ones for the next call. */
  fun current(context: Context): String {
    refresh(context.applicationContext)
    return last
  }

  fun refresh(context: Context) {
    if (!reading.compareAndSet(false, true)) return
    try {
      val t =
        Thread({
          safely { last = read(context).toString() }
          reading.set(false)
        }, "oodle-rum-device")
      t.isDaemon = true
      t.priority = Thread.MIN_PRIORITY
      t.start()
    } catch (t: Throwable) {
      reading.set(false)
      throw t
    }
  }

  private fun read(context: Context): JSONObject {
    val json = JSONObject()
    // One value that fails does not stop the others.
    safely { batteryLevel(context)?.let { json.put("batteryLevel", it) } }
    safely {
      val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
      if (power != null) json.put("lowPowerMode", power.isPowerSaveMode)
    }
    safely {
      val value = Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS, -1)
      if (value >= 0) json.put("screenBrightness", (value / MAX_BRIGHTNESS).coerceAtMost(1.0))
    }
    safely { if (Connectivity.current(context) == "cellular") cellular(context, json) }
    return json
  }

  private fun batteryLevel(context: Context): Double? {
    // The battery broadcast is sticky: this gives the last one, and registers nothing.
    val i = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return null
    val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
    val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
    return if (level >= 0 && scale > 0) level.toDouble() / scale else null
  }

  /** The name of the carrier needs no permission. The SDK asks for none for the network type. */
  @SuppressLint("MissingPermission")
  private fun cellular(context: Context, json: JSONObject) {
    val phone = context.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return
    phone.networkOperatorName?.takeIf { it.isNotBlank() }?.let { json.put("carrierName", it) }
    val allowed =
      context.checkSelfPermission(Manifest.permission.READ_PHONE_STATE) == PackageManager.PERMISSION_GRANTED ||
        (
          Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.READ_BASIC_PHONE_STATE) == PackageManager.PERMISSION_GRANTED
        )
    if (allowed) subtype(phone.dataNetworkType)?.let { json.put("cellularSubtype", it) }
  }

  /** `network.connection.subtype` of OpenTelemetry. */
  private fun subtype(type: Int): String? =
    when (type) {
      TelephonyManager.NETWORK_TYPE_GPRS -> "gprs"
      TelephonyManager.NETWORK_TYPE_EDGE -> "edge"
      TelephonyManager.NETWORK_TYPE_UMTS -> "umts"
      TelephonyManager.NETWORK_TYPE_CDMA -> "cdma"
      TelephonyManager.NETWORK_TYPE_EVDO_0 -> "evdo_0"
      TelephonyManager.NETWORK_TYPE_EVDO_A -> "evdo_a"
      TelephonyManager.NETWORK_TYPE_EVDO_B -> "evdo_b"
      TelephonyManager.NETWORK_TYPE_1xRTT -> "cdma2000_1xrtt"
      TelephonyManager.NETWORK_TYPE_HSDPA -> "hsdpa"
      TelephonyManager.NETWORK_TYPE_HSUPA -> "hsupa"
      TelephonyManager.NETWORK_TYPE_HSPA -> "hspa"
      TelephonyManager.NETWORK_TYPE_HSPAP -> "hspap"
      TelephonyManager.NETWORK_TYPE_EHRPD -> "ehrpd"
      TelephonyManager.NETWORK_TYPE_LTE -> "lte"
      TelephonyManager.NETWORK_TYPE_NR -> "nr"
      TelephonyManager.NETWORK_TYPE_TD_SCDMA -> "td_scdma"
      TelephonyManager.NETWORK_TYPE_GSM -> "gsm"
      else -> null
    }
}
