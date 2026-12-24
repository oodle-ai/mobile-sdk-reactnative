package com.oodleexample

import android.app.Activity
import android.content.Intent
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10
import kotlin.math.sin

/**
 * Stands for a game that shows React Native screens on top of its own. A
 * game engine starts the app in an activity of its own, draws each frame on
 * its own thread, and starts React Native only when the player opens those
 * screens. The process is then old, and React Native can start and end more
 * than once in it.
 *
 * Extras: openAfterMs, the time in the game before the screens open; and
 * closeAfterMs, the time after which they close and open again, once (0:
 * they stay open).
 */
class GameActivity : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private lateinit var game: GLSurfaceView
  private var opens = 0

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    game = GLSurfaceView(this)
    game.setEGLContextClientVersion(2)
    game.setRenderer(Frames())
    setContentView(game)
  }

  override fun onResume() {
    super.onResume()
    game.onResume()
    val closeAfterMs = intent.getIntExtra("closeAfterMs", 0).toLong()
    if (opens > (if (closeAfterMs > 0) 1 else 0)) return
    handler.postDelayed({ open(closeAfterMs) }, intent.getIntExtra("openAfterMs", 5000).toLong())
  }

  override fun onPause() {
    handler.removeCallbacksAndMessages(null)
    game.onPause()
    super.onPause()
  }

  private fun open(closeAfterMs: Long) {
    opens++
    startActivity(Intent(this, MainActivity::class.java))
    if (closeAfterMs <= 0 || opens > 1) return
    // Not on `handler`: this activity pauses when the screens open.
    Handler(Looper.getMainLooper()).postDelayed({ close() }, closeAfterMs)
  }

  /** Closes the screens and ends React Native, so the next open starts new JS in the same process. */
  private fun close() {
    startActivity(Intent(this, GameActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
    handler.postDelayed({ (application as MainApplication).reactNativeHost.clear() }, 1000)
  }

  private class Frames : GLSurfaceView.Renderer {
    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) = Unit

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) = GLES20.glViewport(0, 0, width, height)

    override fun onDrawFrame(gl: GL10?) {
      val blue = (sin(System.nanoTime() / 1e9) + 1) / 2
      GLES20.glClearColor(0.1f, 0.2f, blue.toFloat(), 1f)
      GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT)
    }
  }
}
