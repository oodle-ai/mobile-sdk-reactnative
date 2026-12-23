package ai.oodle.rum

import android.content.Context
import android.os.Process
import android.util.Log
import org.json.JSONObject
import java.io.File
import kotlin.system.exitProcess

/**
 * Writes an uncaught JVM exception to disk before the process dies. The
 * JS side sends it on the next start, on the session that crashed.
 */
object CrashReporter {
  private const val CRASH_FILE = "crash.json"
  /** Written by the JS fatal error handler just before it rethrows. */
  private const val JS_CRASH_MARKER = "js_crash_marker"
  /** A JS fatal reaches native code shortly after the JS handler ran. */
  private const val JS_CRASH_WINDOW_MS = 10_000L
  private const val MAX_STACK_CHARS = 32_000
  /**
   * Two exceptions can each be the cause of the other: initCause()
   * refuses only an exception that is its own cause. A walk of the causes
   * then has no end, and the crash handler would never pass the crash on.
   */
  internal const val MAX_CAUSE_DEPTH = 64

  @Volatile private var installed = false

  @Synchronized
  fun install(context: Context, storage: Storage): Boolean {
    if (installed) return true
    val dir = Storage.directory(context).apply { mkdirs() }
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    // unguarded: it must pass the crash on; its SDK part is in the try below.
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        if (!alreadyReportedByJs(error, storage)) write(dir, thread, error, context.packageName)
      } catch (_: Throwable) {
        // the app's own handler must still run
      }
      if (previous != null) {
        previous.uncaughtException(thread, error)
      } else {
        Process.killProcess(Process.myPid())
        exitProcess(10)
      }
    }
    installed = true
    return true
  }

  /**
   * React Native turns a fatal JS error into a native JavascriptException.
   * The JS handler has already recorded that error with its JS stack, so
   * the native copy is skipped.
   */
  private fun alreadyReportedByJs(error: Throwable, storage: Storage): Boolean {
    for (e in causes(error)) {
      if (e.javaClass.name.endsWith("JavascriptException")) {
        val at = storage.get(JS_CRASH_MARKER)?.toLongOrNull() ?: return false
        return System.currentTimeMillis() - at < JS_CRASH_WINDOW_MS
      }
    }
    return false
  }

  /** [error] and its causes, at most [MAX_CAUSE_DEPTH] of them. */
  internal fun causes(error: Throwable): List<Throwable> {
    val out = mutableListOf(error)
    var e = error
    while (out.size < MAX_CAUSE_DEPTH) {
      val next = e.cause ?: break
      if (next === e) break
      out.add(next)
      e = next
    }
    return out
  }

  private fun write(dir: File, thread: Thread, error: Throwable, process: String) {
    val root = causes(error).last()
    val stack = Log.getStackTraceString(error).let { if (it.length > MAX_STACK_CHARS) it.substring(0, MAX_STACK_CHARS) else it }
    val json = JSONObject()
    json.put("timestamp", System.currentTimeMillis())
    json.put("type", error.javaClass.name)
    json.put("message", error.message ?: root.message ?: error.javaClass.simpleName)
    // The stack starts with the exception, as every JVM stack does: the
    // receiver keys an issue from the first line of a stack. A thread
    // line first gave all the crashes of one thread one issue.
    json.put("stack", "$stack\nThread: ${thread.name}")
    json.put("source", "android")
    json.put("meta", JSONObject().put("process", process))
    writeFile(dir, json)
    // The crash is on disk now. The threads take memory and time, and an
    // app that ran out of memory can fail here.
    json.put("threads", ThreadStacks.ofProcess(thread))
    writeFile(dir, json)
  }

  private fun writeFile(dir: File, json: JSONObject) {
    // A file cut short by the end of the process cannot be read, and
    // consume() deletes it: the crash is lost. The rename is atomic.
    val tmp = File(dir, "$CRASH_FILE.tmp")
    tmp.writeText(json.toString(), Charsets.UTF_8)
    if (!tmp.renameTo(File(dir, CRASH_FILE))) {
      File(dir, CRASH_FILE).writeText(json.toString(), Charsets.UTF_8)
      tmp.delete()
    }
  }

  /**
   * The JVM crash file wins. The system exit record is read in both cases,
   * so that its newest timestamp moves on and an exit is sent once only.
   */
  fun consume(context: Context, storage: Storage): String? {
    val fromSystem = ExitReasons.consume(context.applicationContext, storage)
    val f = File(Storage.directory(context), CRASH_FILE)
    if (!f.exists()) return fromSystem
    val text = f.readText(Charsets.UTF_8)
    f.delete()
    return text
  }
}
