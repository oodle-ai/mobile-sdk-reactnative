package ai.oodle.rum

import android.os.Handler
import android.os.Looper
import android.view.Choreographer

/**
 * The frame rate of the JS thread: a frame callback on that thread, which
 * runs late when JS is busy. JS starts it, so start() runs on the JS
 * thread. A new JS context has a new thread, and starts it again there.
 */
object JsFrames {
  /** Longer gaps mean that the thread was stopped, not busy. */
  private const val PAUSE_NS = 5_000_000_000L

  private val lock = Any()
  // Guarded by lock.
  private var handler: Handler? = null
  private var foreground = true
  private var lastNs = 0L
  private var rate = FrameRate()

  private val callback =
    object : Choreographer.FrameCallback {
      override fun doFrame(frameTimeNanos: Long) {
        safely { onFrame(frameTimeNanos) }
        safely { if (isOnItsThread()) Choreographer.getInstance().postFrameCallback(this) }
      }
    }

  /** False on a callback that is left on the thread of an old JS context. */
  private fun isOnItsThread(): Boolean =
    synchronized(lock) { foreground && handler?.looper === Looper.myLooper() }

  /** Call on the JS thread. */
  fun start() {
    val looper = Looper.myLooper() ?: return
    // The main thread has its own measure (Vitals).
    if (looper === Looper.getMainLooper()) return
    synchronized(lock) { if (handler?.looper !== looper) handler = Handler(looper) }
    post()
  }

  fun stop() {
    val h = synchronized(lock) { handler.also { handler = null } }
    remove(h)
  }

  fun pause() {
    val h =
      synchronized(lock) {
        foreground = false
        handler
      }
    remove(h)
  }

  fun resume() {
    synchronized(lock) { foreground = true }
    post()
  }

  private fun post() {
    val h = synchronized(lock) { if (foreground) handler else null } ?: return
    h.post {
      safely {
        Choreographer.getInstance().removeFrameCallback(callback)
        if (isOnItsThread()) Choreographer.getInstance().postFrameCallback(callback)
        synchronized(lock) { lastNs = 0L }
      }
    }
  }

  private fun remove(h: Handler?) {
    h?.post { safely { Choreographer.getInstance().removeFrameCallback(callback) } }
  }

  private fun onFrame(nowNs: Long) {
    synchronized(lock) {
      val delta = nowNs - lastNs
      val first = lastNs == 0L
      lastNs = nowNs
      if (first || delta <= 0 || delta > PAUSE_NS) rate.breakWindow() else rate.add(delta)
    }
  }

  /** The rate since the last call. */
  internal fun take(): FrameRate = synchronized(lock) { rate.also { rate = FrameRate() } }
}
