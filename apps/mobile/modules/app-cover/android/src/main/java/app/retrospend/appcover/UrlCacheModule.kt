package app.retrospend.appcover

import bolts.Task
import com.facebook.drawee.backends.pipeline.Fresco
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.IOException

/**
 * Empties what React Native's Image keeps of the pictures it showed: in memory,
 * and on disk in cache/image_cache. Fresco only queues the work on disk, and
 * says nothing of a file it could not delete. So this waits for both of its disk
 * caches and then looks at the files itself. It resolves when no file from
 * before the call is there, and fails otherwise, also before React Native has
 * set Fresco up.
 *
 * Empty does not mean that there is no file: a picture still on screen may be
 * written or read again meanwhile, which gives its file a new date. Counting
 * those, this could fail every time.
 */
class UrlCacheModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RetrospendUrlCache")

    AsyncFunction("empty") { promise: Promise ->
      // An old Android tells the date of a file in whole seconds only.
      val calledAt = System.currentTimeMillis() / 1000 * 1000
      val pipeline = Fresco.getImagePipeline()
      val folders = with(pipeline.config) { listOf(mainDiskCacheConfig, smallImageDiskCacheConfig) }
        .map { File(it.baseDirectoryPathSupplier.get(), it.baseDirectoryName) }
      pipeline.clearMemoryCaches()
      val caches = pipeline.config.diskCachesStoreSupplier.get()
      val cleared = listOf(caches.mainBufferedDiskCache, caches.smallImageBufferedDiskCache).map { it.clearAll() }
      // Runs on Fresco's thread: the queue of the app's modules waits for none of it.
      Task.whenAll(cleared).continueWith { done ->
        try {
          done.error?.let { throw it }
          if (folders.any { hasFileFrom(it, calledAt) }) throw IOException("A picture was not deleted")
          promise.resolve()
        } catch (error: Exception) {
          promise.reject("ERR_CACHE_NOT_EMPTIED", "The picture cache was not emptied", error)
        }
      }
    }
  }
}

/** Whether a file last written or read before `time` is in there. Throws when a folder cannot be read. */
internal fun hasFileFrom(folder: File, time: Long): Boolean =
  folder.walk().onFail { _, error -> throw error }.any { it.isFile && it.lastModified() < time }
