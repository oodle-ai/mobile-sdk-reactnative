package ai.oodle.rum

import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Posts a task to the main thread and waits for it to run. A main thread
 * that does not run it within the threshold is an ANR. The main thread
 * stack is taken while it is still blocked, because afterwards it shows
 * only where the thread is now.
 *
 * The thread waits, and does not wake, while the app is in the background
 * or the session is not sampled (stop()).
 */
object Watchdog {
  private const val PAUSE_MS = 500L
  private const val MAX_STACK_FRAMES = 60
  private val gate = Object()
  private var thread: Thread? = null
  @Volatile private var thresholdMs = 5000L
  /** start() was called and stop() was not called after it. */
  @Volatile private var enabled = false
  /**
   * The system does not show an ANR for a stall in the background, and
   * the main thread of a background app can wait for the system on
   * purpose. Stalls are only recorded while the app is in the foreground.
   */
  @Volatile private var foreground = true

  /**
   * Counts the moves to the background. A task posted just before the
   * system freezes the app runs only after it comes back. The watchdog
   * then sees the foreground again, and the time that the app was frozen
   * looks like a stall. A stall during which this count changed is not
   * recorded.
   */
  @Volatile private var pauses = 0L

  fun pause() {
    pauses++
    foreground = false
  }

  fun resume() {
    foreground = true
    wake()
  }

  /** The session is not sampled: its stalls would not be sent. */
  fun stop(): Boolean {
    enabled = false
    return true
  }

  private fun wake() {
    synchronized(gate) { gate.notifyAll() }
  }

  @Synchronized
  fun start(threshold: Long): Boolean {
    thresholdMs = if (threshold > 0) threshold else 5000L
    enabled = true
    wake()
    if (thread != null) return true
    val main = Handler(Looper.getMainLooper())
    val t =
      Thread({
        // An exception other than the interrupt of stop() ends the watchdog, not the app.
        safely {
          try {
            while (true) {
              synchronized(gate) {
                while (!(enabled && foreground)) gate.wait()
              }
              val ran = CountDownLatch(1)
              val epoch = pauses
              val postedAt = SystemClock.uptimeMillis()
              // unguarded: countDown() does not throw.
              main.post { ran.countDown() }
              var stack: String? = null
              var threads: JSONArray? = null
              // One wait to the threshold, not a poll every 100 ms.
              if (!ran.await(thresholdMs, TimeUnit.MILLISECONDS)) {
                // A paused debugger blocks the main thread on purpose.
                if (!Debug.isDebuggerConnected()) {
                  stack = mainStack()
                  threads = safe(null) { ThreadStacks.ofProcess(Looper.getMainLooper().thread) }
                }
                ran.await()
              }
              if (stack != null && foreground && enabled && pauses == epoch) {
                val blocked = SystemClock.uptimeMillis() - postedAt
                val e = JSONObject()
                e.put("type", "anr")
                e.put("timestamp", System.currentTimeMillis() - blocked)
                e.put("duration_ms", blocked)
                e.put("stack", stack)
                if (threads != null) e.put("threads", threads)
                NativeEvents.add(e)
              }
              Thread.sleep(PAUSE_MS)
            }
          } catch (_: InterruptedException) {
            // stopped
          }
        }
      }, "oodle-rum-watchdog")
    t.isDaemon = true
    t.priority = Thread.MIN_PRIORITY
    t.start()
    thread = t
    return true
  }

  private fun mainStack(): String =
    Looper.getMainLooper().thread.stackTrace.take(MAX_STACK_FRAMES).joinToString("\n") { "at $it" }
}
