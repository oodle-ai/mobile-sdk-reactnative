package ai.oodle.rum

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import org.json.JSONObject
import java.io.ByteArrayOutputStream

/**
 * Reads why the previous process ended, from the system record. The JVM
 * handler cannot see a crash in C++ code (Hermes, Fabric, native
 * libraries) or an ANR that the system ended, but the system records
 * both. The JS side sends the result on the next start, as a crash.
 */
object ExitReasons {
  /** The newest exit already handled. Older exits are never sent again. */
  private const val LAST_EXIT_KEY = "last_exit_ts"
  private const val MAX_ABORT_CHARS = 2_000
  private const val MAX_TRACE_CHARS = 16_000
  private const val MAX_TRACE_READ_BYTES = 512_000
  /** A tombstone also has memory dumps, and the threads come first. */
  private const val MAX_TOMBSTONE_READ_BYTES = 4_000_000
  /**
   * The system keeps 16 exits of an app. It adds the tombstones that belong
   * to none of them only when the caller asks for more than it has.
   */
  private const val MAX_EXITS = 64
  /** The longest time between a crash and the end of its process. */
  private const val MAX_DUMP_MS = 60_000L

  fun consume(context: Context, storage: Storage): String? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    return consumeR(context, storage)
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun consumeR(context: Context, storage: Storage): String? {
    val am = context.getSystemService(ActivityManager::class.java) ?: return null
    val processName = context.applicationInfo.processName ?: context.packageName
    val all = am.getHistoricalProcessExitReasons(context.packageName, 0, MAX_EXITS)
    val exits = all.filter { it.processName == processName }
    val last = storage.get(LAST_EXIT_KEY)?.toLongOrNull()
    val newest = exits.maxOfOrNull { it.timestamp } ?: 0L
    // On the first start with the SDK, the exits are from before the SDK
    // was installed and have no session to attach to. The mark is set even
    // when there are none (a new install), or the first crash after it
    // would be taken for one from before the SDK, and dropped.
    if (last == null) {
      storage.set(LAST_EXIT_KEY, maxOf(newest, System.currentTimeMillis()).toString())
      return null
    }
    if (newest > last) storage.set(LAST_EXIT_KEY, newest.toString())
    val exit =
      exits
        .filter { it.timestamp > last }
        .filter { it.reason == ApplicationExitInfo.REASON_CRASH_NATIVE || it.reason == ApplicationExitInfo.REASON_ANR }
        .maxByOrNull { it.timestamp } ?: return null
    return toJson(exit, all).toString()
  }

  @RequiresApi(Build.VERSION_CODES.R)
  private fun toJson(exit: ApplicationExitInfo, all: List<ApplicationExitInfo>): JSONObject {
    val json = JSONObject()
    json.put("timestamp", exit.timestamp)
    val meta = JSONObject().put("process", exit.processName)
    json.put("meta", meta)
    if (exit.reason == ApplicationExitInfo.REASON_ANR) {
      json.put("type", "ANR")
      json.put("message", exit.description?.takeIf { it.isNotBlank() } ?: "Application Not Responding: the system ended the app")
      val trace = read(exit, MAX_TRACE_READ_BYTES)?.let { String(it, Charsets.UTF_8) } ?: ""
      json.put("stack", mainThreadTrace(trace))
      safely { json.put("threads", ThreadStacks.ofTrace(trace)) }
      json.put("source", "anr")
    } else {
      val signal = signalName(exit.status)
      json.put("type", signal)
      json.put("message", "Native crash: $signal" + (exit.description?.takeIf { it.isNotBlank() }?.let { " ($it)" } ?: ""))
      json.put("stack", "")
      json.put("source", "native")
      // Android 11 has the record of a native crash without its trace.
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        safely { readTombstone(exit, all)?.let { putTombstone(json, meta, Tombstone.parse(it)) } }
      }
    }
    return json
  }

  /**
   * The tombstone of a native crash. The system adds it to the exit only when
   * the process ended within a second after the crash. The write of a
   * tombstone can take longer (many threads, a long device log), and the
   * tombstone is then in a record of its own with the same process id.
   */
  @RequiresApi(Build.VERSION_CODES.S)
  private fun readTombstone(exit: ApplicationExitInfo, all: List<ApplicationExitInfo>): ByteArray? =
    read(exit, MAX_TOMBSTONE_READ_BYTES)
      ?: all
        .filter { it !== exit && it.pid == exit.pid && it.reason == ApplicationExitInfo.REASON_CRASH_NATIVE }
        // The system uses a process id again, so an old crash can have it too.
        .filter { exit.timestamp - it.timestamp in 0..MAX_DUMP_MS }
        .sortedByDescending { it.timestamp }
        .firstNotNullOfOrNull { read(it, MAX_TOMBSTONE_READ_BYTES) }

  private fun putTombstone(json: JSONObject, meta: JSONObject, t: Tombstone) {
    json.put("stack", t.stack)
    json.put("threads", t.threadsJson())
    if (t.message.isNotBlank()) meta.put("abort_message", t.message.take(MAX_ABORT_CHARS))
    t.putMeta(meta)
  }

  /** The trace that the system kept, at most [max] bytes of it. */
  @RequiresApi(Build.VERSION_CODES.R)
  private fun read(exit: ApplicationExitInfo, max: Int): ByteArray? =
    try {
      exit.traceInputStream?.use { input ->
        val out = ByteArrayOutputStream()
        val buf = ByteArray(64 * 1024)
        while (out.size() < max) {
          val n = input.read(buf, 0, minOf(buf.size, max - out.size()))
          if (n < 0) break
          out.write(buf, 0, n)
        }
        out.toByteArray()
      }
    } catch (_: Throwable) {
      null
    }

  /** The "main" thread block of the ANR trace, which shows where it was stuck. */
  private fun mainThreadTrace(text: String): String {
    val start = text.indexOf("\"main\"")
    val block =
      if (start < 0) {
        text
      } else {
        val end = text.indexOf("\n\n", start)
        if (end < 0) text.substring(start) else text.substring(start, end)
      }
    return if (block.length > MAX_TRACE_CHARS) block.substring(0, MAX_TRACE_CHARS) else block
  }

  private fun signalName(status: Int): String =
    when (status) {
      4 -> "SIGILL"
      5 -> "SIGTRAP"
      6 -> "SIGABRT"
      7 -> "SIGBUS"
      8 -> "SIGFPE"
      11 -> "SIGSEGV"
      else -> "Signal $status"
    }
}
