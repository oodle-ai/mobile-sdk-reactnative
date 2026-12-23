package ai.oodle.rum

import android.graphics.drawable.LayerDrawable
import android.view.View
import com.facebook.react.uimanager.PixelUtil
import com.facebook.react.uimanager.Spacing
import com.facebook.react.uimanager.style.BorderRadiusProp
import com.facebook.react.views.view.ReactViewBackgroundDrawable

/**
 * The style that React Native drew on a view, in dp. Null when it set none.
 * This version keeps it, in pixels, in the background drawable of the view.
 */
internal object ViewStyle {
  fun backgroundColor(view: View): Int? = drawable(view)?.color

  fun borderWidth(view: View): Float? {
    val d = drawable(view) ?: return null
    val all = d.getBorderWidthOrDefaultTo(0f, Spacing.ALL)
    return PixelUtil.toDIPFromPixel(d.getBorderWidthOrDefaultTo(all, Spacing.TOP))
  }

  /** The drawable gives the color of the whole border for an edge with none. */
  fun borderColor(view: View): Int? = drawable(view)?.getBorderColor(Spacing.TOP)

  fun radius(view: View, widthDp: Float): Float? {
    val style = drawable(view)?.borderRadius ?: return null
    val radius = style.get(BorderRadiusProp.BORDER_TOP_LEFT_RADIUS) ?: style.get(BorderRadiusProp.BORDER_RADIUS)
    return radius?.let { PixelUtil.toDIPFromPixel(it.resolve(view.width.toFloat(), view.height.toFloat())) }
  }

  /** The drawable is the bottom layer when the view also has a ripple. */
  private fun drawable(view: View): ReactViewBackgroundDrawable? {
    val bg = view.background
    val bottom = if (bg is LayerDrawable && bg.numberOfLayers > 0) bg.getDrawable(0) else bg
    return bottom as? ReactViewBackgroundDrawable
  }
}
