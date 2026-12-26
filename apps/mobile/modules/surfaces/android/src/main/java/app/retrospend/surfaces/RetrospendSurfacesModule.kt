package app.retrospend.surfaces

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.core.content.IntentCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import kotlin.concurrent.thread
import org.json.JSONObject

/**
 * Share into Retrospend (Android half). The manifest's SEND filters (added
 * by plugins/with-system-surfaces.js) deliver a text or a file to the main
 * activity; this reads the intent and hands JS one JSON string, the same
 * shape the iOS App Group hand-off uses (src/surfaces/prefill.ts). The file
 * stays a content:// URI; the grant on the intent lasts while the activity
 * does, and nothing here copies or uploads it.
 *
 * And the way out: the share sheet with a text or a file of ours, and the
 * system's screen that asks where to save one.
 */
class RetrospendSurfacesModule : Module() {
  // A share that arrived while the app was running, until JS takes it.
  private var pending: Intent? = null

  /** What was opened over the app and has not answered yet. `source`: the file that is to be saved. */
  private class Opened(val promise: Promise, val source: Uri?) {
    var isOnTop = false
  }

  private var opened: Opened? = null

  override fun definition() = ModuleDefinition {
    Name("RetrospendSurfaces")

    Events("onPending")

    OnNewIntent { intent ->
      if (isShare(intent)) {
        pending = intent
        sendEvent("onPending", mapOf<String, Any>())
      }
    }

    // The share that opened or reached the app, once; null when there is none.
    Function("consumePending") {
      val activity = appContext.currentActivity
      val intent = pending ?: activity?.intent
      pending = null
      if (intent == null || !isShare(intent)) return@Function null
      // Reading it again (a rotation, a resume) must not reopen the composer.
      activity?.intent = Intent(Intent.ACTION_MAIN)
      read(intent)
    }

    AsyncFunction("share") { text: String?, file: String?, mimeType: String, promise: Promise ->
      open(chooser(text, file?.let { Uri.parse(it) }, mimeType), Opened(promise, null))
    }

    AsyncFunction("saveDocument") { file: String, name: String, mimeType: String, promise: Promise ->
      val ask = Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(mimeType)
        .putExtra(Intent.EXTRA_TITLE, name)
      open(ask, Opened(promise, Uri.parse(file)))
    }

    OnActivityResult { _, result ->
      if (result.requestCode == REQUEST) {
        finish(if (result.resultCode == Activity.RESULT_OK) result.data?.data else null)
      }
    }
    OnActivityEntersBackground { opened?.isOnTop = true }
    // An answer comes before this. Without one the person came back another way,
    // through a notification or a link, and nobody else will say that it is over.
    OnActivityEntersForeground { if (opened?.isOnTop == true) finish(null) }
  }

  /** The share sheet without this app: choosing it would open the composer over what is shared. */
  private fun chooser(text: String?, file: Uri?, mimeType: String): Intent {
    val send = Intent(Intent.ACTION_SEND).setType(mimeType)
    if (text != null) send.putExtra(Intent.EXTRA_TEXT, text)
    if (file != null) {
      send.putExtra(Intent.EXTRA_STREAM, file)
      send.clipData = ClipData.newRawUri(null, file)
      send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val context = appContext.throwingActivity
    val own = context.packageManager
      .queryIntentActivities(Intent(send).setPackage(context.packageName), 0)
      .map { ComponentName(it.activityInfo.packageName, it.activityInfo.name) }
    return Intent.createChooser(send, null)
      .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, own.toTypedArray())
  }

  private fun open(intent: Intent, next: Opened) {
    val activity = appContext.throwingActivity
    activity.runOnUiThread {
      // One that never answered is over: its caller deletes its file.
      finish(null)
      opened = next
      try {
        activity.startActivityForResult(intent, REQUEST)
      } catch (e: ActivityNotFoundException) {
        opened = null
        next.promise.reject("ERR_NO_PICKER", "Nothing on this phone can do that", e)
      }
    }
  }

  /** `target`: where the person wants the file, null for nowhere. */
  private fun finish(target: Uri?) {
    val mine = opened ?: return
    opened = null
    val source = mine.source
    if (source == null) {
      mine.promise.resolve(null)
      return
    }
    val resolver = appContext.reactContext?.contentResolver
    if (target == null || resolver == null) {
      mine.promise.resolve(false)
      return
    }
    // The place may be in a cloud, and slow.
    thread {
      try {
        resolver.openInputStream(source).use { from ->
          resolver.openOutputStream(target, "wt").use { to ->
            if (from == null || to == null) throw IOException("No stream")
            from.copyTo(to)
          }
        }
        mine.promise.resolve(true)
      } catch (e: Exception) {
        // Half a file is no copy of a key.
        runCatching { DocumentsContract.deleteDocument(resolver, target) }
        mine.promise.reject("ERR_NOT_SAVED", "The file was not saved", e)
      }
    }
  }

  private companion object {
    const val REQUEST = 7391
  }

  private fun isShare(intent: Intent) = intent.action == Intent.ACTION_SEND

  private fun read(intent: Intent): String {
    val json = JSONObject().put("kind", "share")
    intent.getStringExtra(Intent.EXTRA_TEXT)?.let { json.put("text", it) }
    val uri = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
    if (uri != null) {
      json.put(
        "file",
        JSONObject()
          .put("uri", uri.toString())
          .put("mime", intent.type ?: "application/octet-stream")
          .put("name", displayName(uri))
      )
    }
    return json.toString()
  }

  private fun displayName(uri: Uri): String {
    val resolver = appContext.reactContext?.contentResolver ?: return uri.lastPathSegment ?: ""
    return try {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
      } ?: uri.lastPathSegment ?: ""
    } catch (e: Exception) {
      uri.lastPathSegment ?: ""
    }
  }
}
