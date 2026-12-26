package app.retrospend.appcover

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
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
 * `veil` paints every window of ours over right before one starts, and marks them
 * secure. It waits for nothing and never fails: it is no reason not to start.
 *
 * The paint comes off when our activity is resumed and one of our windows has the
 * focus and keeps it, and for no other reason. Being resumed is no return: a
 * share sheet that is left through recents closes itself, and ours is on top
 * while the system takes its picture. Until then every frame looks for a window
 * that is new, such as a sheet made anew by a rotation, and paints it too.
 */
class RetrospendAppCoverModule : Module() {
  private companion object {
    /** The focus passes through our window on the way to recents. */
    const val STAYS_MS = 200L
    /** What was to start is on top by then. */
    const val STARTS_MS = 1000L
    const val OUT_OF_SIGHT_MS = 250L
  }

  @Volatile private var isOn = false
  @Volatile private var isSecure = false
  @Volatile private var isInFront = true
  /** The view whose focus is watched: a sheet that opens takes the focus from it. */
  private var watched: View? = null
  private val onFocus = ViewTreeObserver.OnWindowFocusChangeListener { update() }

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

    // Answers once every window has the paint on it, in one pass of the main thread.
    AsyncFunction("veil") { color: Int, promise: Promise ->
      main.post {
        veil(color)
        promise.resolve(null)
      }
    }

    // Not the JavaScript timer's job: that one stops in the background.
    Function("clearClipboardAfter") { ms: Int ->
      clearLater(ms.toLong())
      null
    }

    OnActivityEntersForeground {
      isInFront = true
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
  private class Veil(val window: View, color: Int) : View.OnLayoutChangeListener {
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

  // All of it is touched on the main thread only.
  private val veils = mutableListOf<Veil>()
  private var isVeiled = false
  private var veilColor = 0
  private var veiledAt = 0L
  /** Our app was not in front, or had not the focus, at some time since the paint went on. */
  private var hasLeft = false
  /** Since when one of our windows has the focus, in front; 0 when none has. */
  private var focusSince = 0L

  private fun veil(color: Int) {
    val isRunning = isVeiled
    isVeiled = true
    veilColor = color
    veiledAt = SystemClock.uptimeMillis()
    hasLeft = false
    focusSince = 0L
    paintNew()
    update()
    if (!isRunning) Choreographer.getInstance().postFrameCallback(onFrame)
  }

  /** Paints the windows that have none yet, and forgets the ones that closed. */
  private fun paintNew() {
    veils.removeAll { !it.window.isAttachedToWindow }
    val fresh = ourWindows().filter { window -> window.isAttachedToWindow && veils.none { it.window === window } }
    if (fresh.isEmpty()) return
    veils += fresh.map { Veil(it, veilColor) }
    appContext.currentActivity?.let { markSheets(it, true) }
  }

  private val onFrame = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      if (isBack(SystemClock.uptimeMillis())) {
        isVeiled = false
        veils.forEach { it.lift() }
        veils.clear()
        update()
        return
      }
      paintNew()
      // With none of ours on screen nothing is drawn, and nothing is urgent.
      if (veils.none { it.window.windowVisibility == View.VISIBLE }) {
        main.postDelayed({ doFrame(0) }, OUT_OF_SIGHT_MS)
      } else {
        Choreographer.getInstance().postFrameCallback(this)
      }
    }
  }

  /** Whether the person is back in the app, and stays. */
  private fun isBack(now: Long): Boolean {
    val host = appContext.currentActivity
    // Beside another app in a split screen ours is seen without the focus.
    val isHeld = host != null && isInFront &&
      (host.isInMultiWindowMode || ourWindows().any { it.hasWindowFocus() })
    if (!isHeld) {
      focusSince = 0L
      hasLeft = true
      return false
    }
    if (focusSince == 0L) focusSince = now
    // Or nothing ever came on top: it could not start.
    return now - focusSince > STAYS_MS && (hasLeft || now - veiledAt > STARTS_MS)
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
      val secure = isSecure || isVeiled || (!hasSwitch && isOn && !isInFront)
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
    for (view in ourWindows()) {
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
    for (window in ourWindows()) {
      val field = window.findFocus() as? EditText ?: continue
      if (field.imeOptions and flag != 0) continue
      field.imeOptions = field.imeOptions or flag
      // The keyboard read the options as it came up.
      val keyboard = field.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
      keyboard.restartInput(field)
    }
  }

  /** What the windows of our activity have in common. It keeps it when it is made anew by a rotation. */
  private var ourToken: IBinder? = null

  /**
   * The windows of our activity: its own, its sheets, and what is open over one of
   * those. Another activity may run in this process, as the one that crops a
   * picture: its window is on top because it was asked for, and has another token.
   *
   * One that names none is ours. Before Android 9 a dialog is added with a copy of
   * its attributes, which gets the token, and the first change of them, such as a
   * flag, puts the ones without it in place (Dialog.show, onWindowAttributesChanged).
   */
  private fun ourWindows(): List<View> {
    val main = appContext.currentActivity?.window?.decorView
    main?.let(::tokenOf)?.let { ourToken = it }
    val token = ourToken ?: return listOfNotNull(main)
    val all = windows()
    // The list could not be read: better its own window than none.
    if (all.isEmpty()) return listOfNotNull(main)
    val own = all.filter { window -> tokenOf(window).let { it == null || it == token } }
    // A menu names the window it hangs on.
    val held = own.mapNotNull { it.windowToken }
    return own + all.filter { tokenOf(it) in held }
  }

  private fun tokenOf(window: View): IBinder? =
    (window.layoutParams as? WindowManager.LayoutParams)?.token

  /** Every window of the process. Before Android 10 the list has no public name; it was never closed off there. */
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
