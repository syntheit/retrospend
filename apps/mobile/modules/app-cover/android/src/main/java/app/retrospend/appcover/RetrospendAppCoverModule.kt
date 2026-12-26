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
 * before one starts, `veil` paints every window of ours over, and answers once
 * that is on screen. While it is up it is looked at in every frame: a window that
 * opens (a sheet made anew by a rotation) is painted before it is drawn, and one
 * that closed is not waited for.
 *
 * Being resumed is no return. A share sheet that is left through recents closes
 * itself, and our activity is on top and resumed while the system takes its
 * picture. So the paint comes off when one of our windows has the focus and
 * keeps it: once `unveil` said that the call is over, or, should it never say so,
 * a while after the other activity was gone.
 */
class RetrospendAppCoverModule : Module() {
  private companion object {
    /** The app itself draws within a few frames. When it did not by now it will not. */
    const val NO_FRAME_MS = 2000L
    /** A sheet that was not drawn for so long is on its way out. */
    const val CLOSING_MS = 300L
    /** The focus passes through our window on the way to recents. */
    const val STAYS_MS = 200L
    /** What a call opened is up by then. */
    const val STARTS_MS = 1000L
    /** The longest the person sees the paint when nobody says that it is over. */
    const val NO_WORD_MS = 3000L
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

    AsyncFunction("veil") { color: Int, promise: Promise ->
      val host = appContext.currentActivity
      if (host == null) {
        promise.reject("ERR_NOT_VEILED", "The app is not on screen", null)
      } else {
        host.runOnUiThread { veil(color, promise) }
      }
    }
    // `failed`: nothing came up. Answers once the paint is off.
    AsyncFunction("unveil") { failed: Boolean, promise: Promise ->
      main.post {
        if (veils.isEmpty()) {
          promise.resolve(null)
        } else {
          lifted += promise
          overSince = SystemClock.uptimeMillis()
          hasFailed = failed
        }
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

  /** A plain color over all of a window, and whether it was drawn with it. */
  private class Veil(val window: View, color: Int) :
    View.OnLayoutChangeListener, ViewTreeObserver.OnPreDrawListener {
    private val paint = ColorDrawable(color)
    var isDrawn = false
      private set

    init {
      paint.setBounds(0, 0, window.width, window.height)
      window.overlay.add(paint)
      window.addOnLayoutChangeListener(this)
      window.viewTreeObserver.addOnPreDrawListener(this)
      window.invalidate()
    }

    override fun onPreDraw(): Boolean {
      isDrawn = true
      return true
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

    /**
     * Whether it has to be waited for. A sheet that is open is drawn at once; one
     * that is closing may never be again, and has the paint on it if it is.
     */
    fun isOwed(age: Long): Boolean {
      if (isDrawn) return false
      window.invalidate()
      val type = (window.layoutParams as? WindowManager.LayoutParams)?.type
      return type == WindowManager.LayoutParams.TYPE_BASE_APPLICATION || age < CLOSING_MS
    }

    fun lift() {
      window.removeOnLayoutChangeListener(this)
      window.viewTreeObserver.removeOnPreDrawListener(this)
      window.overlay.remove(paint)
    }
  }

  // All of it is touched on the main thread only.
  private val veils = mutableListOf<Veil>()
  private var veilColor = 0
  private var veiledAt = 0L
  /** Waits for the paint to be on screen. */
  private var covering: Promise? = null
  /** Frames since every window was drawn with it. */
  private var frames = 0
  /** Wait for it to be off. */
  private val lifted = mutableListOf<Promise>()
  /** Our app was not in front, or had not the focus, at some time since the paint went up. */
  private var hasLeft = false
  /** When the call that opened the other activity was over; 0 while it is not. */
  private var overSince = 0L
  private var hasFailed = false
  /** Since when one of our windows has the focus, in front; 0 when none has. */
  private var focusSince = 0L

  private fun veil(color: Int, promise: Promise) {
    // One after another: the paint stays, and what was asked of it starts over.
    covering?.reject("ERR_NOT_VEILED", "Another one started", null)
    covering = promise
    veilColor = color
    veiledAt = SystemClock.uptimeMillis()
    frames = 0
    hasLeft = false
    overSince = 0L
    hasFailed = false
    focusSince = 0L
    val isRunning = veils.isNotEmpty()
    paintAll()
    if (!isRunning) Choreographer.getInstance().postFrameCallback(onFrame)
  }

  private fun shownWindows() = windows().filter {
    it.isAttachedToWindow && it.isShown && it.windowVisibility == View.VISIBLE && it.width > 0 && it.height > 0
  }

  /** Paints the windows that are new and forgets the ones that are gone. */
  private fun paintAll(): List<Veil> {
    val shown = shownWindows()
    val isGone = { veil: Veil -> !veil.window.isAttachedToWindow }
    veils.filter(isGone).forEach { it.lift() }
    veils.removeAll(isGone)
    val fresh = shown.filter { window -> veils.none { it.window === window } }
    if (fresh.isNotEmpty()) {
      veils += fresh.map { Veil(it, veilColor) }
      appContext.currentActivity?.let { if (isSecure) markSheets(it, true) }
    }
    return veils.filter { it.window in shown }
  }

  private val onFrame = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      val now = SystemClock.uptimeMillis()
      val shown = paintAll()
      if (!answer(shown, now) || isBack(now)) return liftAll()
      // With none of ours on screen nothing is drawn, and nothing is urgent.
      if (shown.isEmpty()) {
        main.postDelayed({ doFrame(0) }, OUT_OF_SIGHT_MS)
      } else {
        Choreographer.getInstance().postFrameCallback(this)
      }
    }
  }

  /** Answers whoever waits for the paint. False when it does not get on screen: then nothing may start. */
  private fun answer(shown: List<Veil>, now: Long): Boolean {
    val waiting = covering ?: return true
    val isDrawn = shown.isNotEmpty() && shown.none { it.isOwed(now - veiledAt) }
    // Drawn in one frame, handed over in the next, on screen by the one after.
    frames = if (isDrawn) frames + 1 else 0
    if (frames > 2) {
      covering = null
      waiting.resolve(null)
    } else if (now - veiledAt > NO_FRAME_MS) {
      covering = null
      waiting.reject("ERR_NOT_VEILED", "The app could not be covered", null)
      return false
    }
    return true
  }

  /** Whether the person is back in the app, and stays. */
  private fun isBack(now: Long): Boolean {
    val host = appContext.currentActivity
    // Beside another app in a split screen ours is seen without the focus.
    val isHeld = host != null && isInFront &&
      (host.isInMultiWindowMode || windows().any { it.hasWindowFocus() })
    if (covering != null) return false
    if (!isHeld) {
      focusSince = 0L
      // A question of the system's takes the focus and leaves us in front.
      hasLeft = true
      return false
    }
    if (focusSince == 0L) focusSince = now
    val held = now - focusSince
    // No word that it is over: it is not coming any more.
    if (overSince == 0L) return held > NO_WORD_MS
    // A call may be over as it starts what it opens.
    return held > STAYS_MS && (hasLeft || hasFailed || now - overSince > STARTS_MS)
  }

  private fun liftAll() {
    veils.forEach { it.lift() }
    veils.clear()
    lifted.forEach { it.resolve(null) }
    lifted.clear()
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
