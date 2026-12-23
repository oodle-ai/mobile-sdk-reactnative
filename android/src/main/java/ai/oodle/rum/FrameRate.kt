package ai.oodle.rum

/** The average, lowest and highest rate of a series of frames, over windows of one second. */
internal class FrameRate {
  val average: Double
    get() = if (sumNs > 0) frames * 1e9 / sumNs else 0.0
  var min = 0.0
    private set
  var max = 0.0
    private set
  private var frames = 0L
  private var sumNs = 0L
  private var windowNs = 0L
  private var windowFrames = 0

  /** A frame came [deltaNs] after the last one. */
  fun add(deltaNs: Long) {
    frames++
    sumNs += deltaNs
    windowFrames++
    windowNs += deltaNs
    if (windowNs < 1_000_000_000L) return
    val fps = windowFrames * 1e9 / windowNs
    if (min == 0.0 || fps < min) min = fps
    if (fps > max) max = fps
    breakWindow()
  }

  /** No frames were drawn for some time: the open window has no rate. */
  fun breakWindow() {
    windowNs = 0
    windowFrames = 0
  }
}
