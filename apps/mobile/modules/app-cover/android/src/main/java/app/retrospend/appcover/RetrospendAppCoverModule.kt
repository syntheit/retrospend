package app.retrospend.appcover

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowManager
import android.view.inspector.WindowInspector
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Keeps a protected account, and any secret on screen, out of the picture
 * Android keeps of the app for the app switcher.
 *
 * Android 13 and up has a switch for a protected account, which leaves the
 * person's own screenshots alone. Before that there is only the secure flag, set
 * as the app leaves the front. With `secure`, for a secret on screen, every
 * window of ours has that flag on every version, for as long as it lasts. A sheet
 * is a window of its own, and it is what shows the key. Screenshots are refused
 * then.
 *
 * None of that holds with another activity on top (the share sheet, a picker, the
 * camera, a question about a permission): the picture is of the whole task, and
 * the system goes by the windows of the top activity (seen on Android 8). So
 * before one starts, `veil` paints every window of ours over, and answers once
 * that is on screen. It comes off as soon as our activity is resumed, or has the
 * focus again, whatever became of the other one; `unveil` is for one that never
 * came up. A new activity of ours has new windows, with nothing over them.
 */
class RetrospendAppCoverModule : Module() {
  private companion object {
    /** A window that is on screen draws within a few frames. One that did not by now will not. */
    const val NO_FRAME_MS = 2000L
  }

  @Volatile private var isOn = false
  @Volatile private var isSecure = false
  @Volatile private var isInFront = true
  /** The view whose focus is watched: a sheet that opens takes the focus from it. */
  private var watched: View? = null
  private val onFocus = ViewTreeObserver.OnWindowFocusChangeListener { hasFocus ->
    if (hasFocus && hasLeft) unveil()
    update()
  }

  override fun definition() = ModuleDefinition {
    Name("RetrospendAppCover")

    // The color is for iOS; null turns it off.
    Function("set") { color: String?, secure: Boolean ->
      isOn = color != null
      isSecure = isOn && secure
      update()
      null
    }

    // React Native has no prop for it.
    Function("quietKeyboard") {
      appContext.currentActivity?.runOnUiThread { quietKeyboard() }
      null
    }

    AsyncFunction("veil") { color: Int, promise: Promise ->
      val host = appContext.currentActivity
      if (host == null) {
        promise.reject("ERR_NOT_VEILED", "The app is not on screen", null)
      } else {
        host.runOnUiThread { veil(color, promise) }
      }
    }
    Function("unveil") {
      main.post { unveil() }
      null
    }

    // Not the JavaScript timer's job: that one stops in the background.
    Function("clearClipboardAfter") { ms: Int ->
      clearLater(ms.toLong())
      null
    }

    OnActivityEntersForeground {
      isInFront = true
      if (hasLeft) unveil()
      // A new activity starts without any of it.
      update()
    }
    OnActivityEntersBackground {
      isInFront = false
      hasLeft = true
      update()
    }
  }

  private val main = Handler(Looper.getMainLooper())

  /** A plain color over all of a window. */
  private class Veil(private val window: View, color: Int) : View.OnLayoutChangeListener {
    private val paint = ColorDrawable(color)

    init {
      paint.setBounds(0, 0, window.width, window.height)
      window.overlay.add(paint)
      window.addOnLayoutChangeListener(this)
    }

    override fun onLayoutChange(
      view: View,
      left: Int,
      top: Int,
      right: Int,
      bottom: Int,
      wasLeft: Int,
      wasTop: Int,
      wasRight: Int,
      wasBottom: Int
    ) {
      paint.setBounds(0, 0, right - left, bottom - top)
    }

    fun lift() {
      window.removeOnLayoutChangeListener(this)
      window.overlay.remove(paint)
    }
  }

  private var veils = emptyList<Veil>()
  /** Our activity was not in front at some time since the veil went up. */
  private var hasLeft = false

  private fun unveil() {
    veils.forEach { it.lift() }
    veils = emptyList()
  }

  /** Rejects, with nothing over the app, when it does not get on screen: then nothing may start. */
  private fun veil(color: Int, promise: Promise) {
    unveil()
    hasLeft = false
    val shown = windows().filter { it.isShown && it.width > 0 && it.height > 0 }
    var waiting = shown.size
    var isOver = false
    val fail = Runnable {
      if (!isOver) {
        isOver = true
        unveil()
        promise.reject("ERR_NOT_VEILED", "The app could not be covered", null)
      }
    }
    if (shown.isEmpty()) {
      fail.run()
      return
    }
    veils = shown.map { Veil(it, color) }
    for (window in shown) {
      afterFrame(window) {
        waiting -= 1
        if (waiting == 0 && !isOver) {
          isOver = true
          main.removeCallbacks(fail)
          promise.resolve(null)
        }
      }
    }
    main.postDelayed(fail, NO_FRAME_MS)
  }

  /** Runs once the next frame of this window is on screen. */
  private fun afterFrame(window: View, done: () -> Unit) {
    window.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
      override fun onPreDraw(): Boolean {
        window.viewTreeObserver.removeOnPreDrawListener(this)
        // Drawn in this frame, handed over in the next, on screen by the one after.
        val frames = Choreographer.getInstance()
        frames.postFrameCallback { frames.postFrameCallback { done() } }
        return true
      }
    })
    window.invalidate()
  }

  private var clearing: Runnable? = null

  private fun clearLater(ms: Long) {
    val context = appContext.reactContext ?: return
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    val ours = copiedAt(clipboard)
    clearing?.let { main.removeCallbacks(it) }
    val clear = Runnable {
      // In the background it answers nothing, and then the key must not stay.
      val now = copiedAt(clipboard)
      if (now == null || ours == null || now == ours) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
          clipboard.clearPrimaryClip()
        } else {
          clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
        }
      }
    }
    clearing = clear
    main.postDelayed(clear, ms)
  }

  /** When what is on the clipboard was copied; null when the app may not see that. Never the text. */
  private fun copiedAt(clipboard: ClipboardManager): Long? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) clipboard.primaryClipDescription?.timestamp else null

  private fun update() {
    val host = appContext.currentActivity ?: return
    host.runOnUiThread {
      val hasSwitch = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
      if (hasSwitch) host.setRecentsScreenshotEnabled(!isOn)
      val secure = isSecure || (!hasSwitch && isOn && !isInFront)
      if (secure) {
        host.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      } else {
        host.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
      watchFocus(host, isSecure)
      markSheets(host, secure)
    }
  }

  /** A sheet that opens while the flag is on gets it as it takes the focus, if it did not inherit it. */
  private fun watchFocus(host: Activity, wanted: Boolean) {
    val decor = host.window.decorView
    if (wanted && watched === decor) return
    watched?.viewTreeObserver?.removeOnWindowFocusChangeListener(onFocus)
    watched = if (wanted) decor else null
    watched?.viewTreeObserver?.addOnWindowFocusChangeListener(onFocus)
  }

  private fun markSheets(host: Activity, wanted: Boolean) {
    val flag = WindowManager.LayoutParams.FLAG_SECURE
    for (view in windows()) {
      if (view === host.window.decorView) continue
      val params = view.layoutParams as? WindowManager.LayoutParams ?: continue
      if ((params.flags and flag != 0) == wanted) continue
      params.flags = if (wanted) params.flags or flag else params.flags and flag.inv()
      try {
        host.windowManager.updateViewLayout(view, params)
      } catch (_: IllegalArgumentException) {
        // It closed meanwhile.
      }
    }
  }

  /** The field may be in a sheet, which is a window of its own. */
  private fun quietKeyboard() {
    val flag = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
    for (window in windows()) {
      val field = window.findFocus() as? EditText ?: continue
      if (field.imeOptions and flag != 0) continue
      field.imeOptions = field.imeOptions or flag
      // The keyboard read the options as it came up.
      val keyboard = field.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
      keyboard.restartInput(field)
    }
  }

  /** Every window of the app. Before Android 10 the list has no public name; it was never closed off there. */
  @SuppressLint("PrivateApi", "DiscouragedPrivateApi")
  private fun windows(): List<View> {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return WindowInspector.getGlobalWindowViews()
    return try {
      val type = Class.forName("android.view.WindowManagerGlobal")
      val all = type.getMethod("getInstance").invoke(null)
      val field = type.getDeclaredField("mViews")
      field.isAccessible = true
      (field.get(all) as List<*>).filterIsInstance<View>()
    } catch (_: ReflectiveOperationException) {
      // The activity's own window is marked, and a sheet opened after that inherits it.
      emptyList()
    }
  }
}
