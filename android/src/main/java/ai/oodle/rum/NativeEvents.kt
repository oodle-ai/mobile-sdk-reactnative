package ai.oodle.rum

import org.json.JSONArray
import org.json.JSONObject

/** Events found by native code (ANRs, long tasks of the main thread), held until JS collects them. */
object NativeEvents {
  private const val MAX = 50
  /** Long tasks leave room for the ANRs. */
  private const val MAX_WITH_LONG_TASKS = 40
  private val events = ArrayList<JSONObject>()

  @Synchronized
  fun add(event: JSONObject) {
    if (events.size >= MAX) events.removeAt(0)
    events.add(event)
  }

  /** Adds an event that can be left out when many wait. */
  @Synchronized
  fun addIfRoom(event: JSONObject) {
    if (events.size < MAX_WITH_LONG_TASKS) events.add(event)
  }

  @Synchronized
  fun drain(): String {
    val out = JSONArray()
    for (e in events) out.put(e)
    events.clear()
    return out.toString()
  }
}
