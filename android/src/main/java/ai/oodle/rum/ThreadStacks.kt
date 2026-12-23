package ai.oodle.rum

import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject

/** The threads of a crash, an ANR or a system record, in the form that JS reads. */
object ThreadStacks {
  const val MAX_THREADS = 100
  const val MAX_FRAMES = 48

  fun thread(name: String, crashed: Boolean, state: String?, stack: String): JSONObject {
    val json = JSONObject()
    json.put("name", name)
    json.put("crashed", crashed)
    if (!state.isNullOrEmpty()) json.put("state", state)
    json.put("stack", stack)
    return json
  }

  /**
   * The Java stacks of all threads. The crashed thread is first, then the
   * main thread: JS keeps the first ones when the report is too long.
   */
  fun ofProcess(crashed: Thread?): JSONArray {
    val main = Looper.getMainLooper().thread
    val out = JSONArray()
    Thread.getAllStackTraces()
      .entries
      .sortedBy {
        when (it.key) {
          crashed -> 0
          main -> 1
          else -> 2
        }
      }
      .take(MAX_THREADS)
      .forEach { (t, frames) ->
        val stack = frames.take(MAX_FRAMES).joinToString("\n") { "at $it" }
        out.put(thread(t.name, t === crashed, t.state.name.lowercase(), stack))
      }
    return out
  }

  /** A line that starts a thread in an ANR trace: "main" prio=5 tid=1 Blocked. */
  private val header = Regex("^\"(.*?)\"\\s.*?\\btid=\\d+\\s*(\\S*)")

  /** The threads of an ANR trace of the system, the main thread first. */
  fun ofTrace(trace: String): JSONArray {
    val threads = ArrayList<JSONObject>()
    for (block in trace.split("\n\n")) {
      val lines = block.trim('\n').lines()
      val at = lines.indexOfFirst { header.containsMatchIn(it) }
      if (at < 0) continue
      val m = header.find(lines[at]) ?: continue
      val name = m.groupValues[1]
      val stack =
        lines.drop(at + 1).map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith("|") }.take(MAX_FRAMES).joinToString("\n")
      threads.add(thread(name, name == "main", m.groupValues[2].lowercase(), stack))
    }
    val out = JSONArray()
    threads.sortedBy { if (it.getBoolean("crashed")) 0 else 1 }.take(MAX_THREADS).forEach { out.put(it) }
    return out
  }
}
