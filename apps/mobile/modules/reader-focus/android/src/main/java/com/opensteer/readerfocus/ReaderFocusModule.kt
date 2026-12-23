package com.opensteer.readerfocus

import android.annotation.SuppressLint
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import java.util.WeakHashMap

class ReaderFocusModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OpensteerReaderFocus")
    View(ReaderFocusView::class) {}
    // React Native reports a view as focused, which TalkBack follows only to one that takes the
    // keyboard. This is the action TalkBack's own cursor moves by.
    AsyncFunction("moveTo") { view: View ->
      view.performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null)
    }.runOnQueue(Queues.MAIN)
  }
}

/**
 * While it is in a window, TalkBack reaches only the view it stands in. Everything beside that view
 * and beside each view around it is hidden, up to the window, and shown again as it was when this
 * goes. What was hidden already is left to whoever hid it.
 */
@SuppressLint("ViewConstructor")
class ReaderFocusView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  /** Each view hidden here, and what it was before. */
  private val hidden = WeakHashMap<View, Int>()

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    hold()
    // And what the same change of the screen is still putting beside it.
    post { if (isAttachedToWindow) hold() }
  }

  private fun hold() {
    var inside = parent as? ViewGroup
    while (inside != null) {
      val around = inside.parent as? ViewGroup ?: break
      for (index in 0 until around.childCount) {
        val beside = around.getChildAt(index)
        if (beside === inside || beside.importantForAccessibility == HIDDEN) continue
        hidden[beside] = beside.importantForAccessibility
        beside.importantForAccessibility = HIDDEN
      }
      inside = around
    }
  }

  override fun onDetachedFromWindow() {
    for ((view, before) in hidden) {
      if (view.importantForAccessibility == HIDDEN) view.importantForAccessibility = before
    }
    hidden.clear()
    super.onDetachedFromWindow()
  }

  private companion object {
    const val HIDDEN = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
  }
}
