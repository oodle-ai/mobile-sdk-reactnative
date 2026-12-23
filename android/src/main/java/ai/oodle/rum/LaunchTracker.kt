package ai.oodle.rum

import android.app.Activity
import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import org.json.JSONObject

/**
 * Finds the launches of the app: an activity is created when the app has
 * none. LaunchProvider installs it before the code of the app runs, so it
 * sees the first activity, which comes before the JS and this module.
 *
 * The kinds of a launch, and the times that they start, are those of the
 * reference SDK:
 * - cold: the first activity comes at most COLD_GAP_MS after the start of
 *   the process. The launch starts with the process.
 * - warm: the process ran before, for a push message or a job, or since an
 *   earlier launch whose activity ended. The user did not wait for the
 *   start of the process, so the launch starts with the activity.
 */
internal object LaunchTracker : Application.ActivityLifecycleCallbacks {
  private const val COLD_GAP_MS = 10_000L

  private var installed = false
  private var activities = 0
  private var firstActivity = true
  /** The last activity ended for a new configuration (a rotation): the next one replaces it. */
  private var recreating = false
  private var launch: JSONObject? = null

  @Synchronized
  fun install(context: Context) {
    if (installed) return
    val app = context.applicationContext as? Application ?: return
    app.registerActivityLifecycleCallbacks(this)
    installed = true
  }

  /**
   * The launch since the last call, as JSON, once: "{}" for none. Null
   * when the tracker does not run (the app removed the provider from its
   * manifest, or uses the SDK in a second process).
   */
  @Synchronized
  fun take(): String? {
    if (!installed) return null
    val json = launch?.toString() ?: "{}"
    launch = null
    return json
  }

  @Synchronized
  private fun created(savedState: Bundle?) {
    activities++
    val replaces = recreating
    recreating = false
    if (activities != 1 || replaces) return
    val processAge = SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()
    val cold = firstActivity && processAge <= COLD_GAP_MS
    firstActivity = false
    launch =
      JSONObject()
        .put("type", if (cold) "cold" else "warm")
        .put("startMs", if (cold) DeviceInfo.processStartMs() else System.currentTimeMillis())
        // Android ended the app in the background, and the user came back to it.
        .put("savedState", savedState != null)
  }

  @Synchronized
  private fun destroyed(activity: Activity) {
    if (activities > 0) activities--
    recreating = activity.isChangingConfigurations
  }

  // From Android 10. It has the saved state also when the activity gives
  // null to super.onCreate, as react-native-screens asks apps to do.
  override fun onActivityPreCreated(activity: Activity, savedInstanceState: Bundle?) {
    safely { created(savedInstanceState) }
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
    safely { if (Build.VERSION.SDK_INT < 29) created(savedInstanceState) }
  }

  override fun onActivityDestroyed(activity: Activity) {
    safely { destroyed(activity) }
  }

  override fun onActivityStarted(activity: Activity) = Unit

  override fun onActivityResumed(activity: Activity) = Unit

  override fun onActivityPaused(activity: Activity) = Unit

  override fun onActivityStopped(activity: Activity) = Unit

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
}
