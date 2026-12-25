package app.retrospend.appcover

import android.os.Build
import android.view.WindowManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Keeps a protected account out of the picture Android keeps of the app for the
 * app switcher. Nothing is drawn over the app, so nothing flashes, also behind
 * the share sheet, a picker or the camera, which are activities of their own.
 *
 * Android 13 and up has a switch for exactly this. Before that the window is
 * marked secure while the app is not in front, which the system reads when it
 * takes the picture. It stays unmarked in front, so the person can still take
 * screenshots.
 */
class RetrospendAppCoverModule : Module() {
  @Volatile private var isOn = false

  override fun definition() = ModuleDefinition {
    Name("RetrospendAppCover")

    // The color is for iOS; null turns it off.
    Function("set") { color: String? ->
      isOn = color != null
      keepOut(isOn)
      null
    }

    OnActivityEntersForeground {
      // A new activity starts without it.
      if (isOn) keepOut(true)
      markSecure(false)
    }
    OnActivityEntersBackground { if (isOn) markSecure(true) }
  }

  private fun keepOut(wanted: Boolean) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val host = appContext.currentActivity ?: return
    host.runOnUiThread { host.setRecentsScreenshotEnabled(!wanted) }
  }

  private fun markSecure(wanted: Boolean) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
    val host = appContext.currentActivity ?: return
    host.runOnUiThread {
      if (wanted) {
        host.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      } else {
        host.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
    }
  }
}
