package ai.oodle.rum

import android.view.View
import com.facebook.react.uimanager.BackgroundStyleApplicator
import com.facebook.react.uimanager.style.BorderRadiusProp
import com.facebook.react.uimanager.style.LogicalEdge

/** The style that React Native drew on a view, in dp. Null when it set none. */
internal object ViewStyle {
  fun backgroundColor(view: View): Int? = BackgroundStyleApplicator.getBackgroundColor(view)

  fun borderWidth(view: View): Float? =
    BackgroundStyleApplicator.getBorderWidth(view, LogicalEdge.ALL)
      ?: BackgroundStyleApplicator.getBorderWidth(view, LogicalEdge.TOP)

  fun borderColor(view: View): Int? =
    BackgroundStyleApplicator.getBorderColor(view, LogicalEdge.ALL)
      ?: BackgroundStyleApplicator.getBorderColor(view, LogicalEdge.TOP)

  fun radius(view: View, widthDp: Float): Float? =
    (BackgroundStyleApplicator.getBorderRadius(view, BorderRadiusProp.BORDER_RADIUS)
        ?: BackgroundStyleApplicator.getBorderRadius(view, BorderRadiusProp.BORDER_TOP_LEFT_RADIUS))
      ?.resolve(widthDp, view.height * widthDp / view.width)
      ?.horizontal
}
