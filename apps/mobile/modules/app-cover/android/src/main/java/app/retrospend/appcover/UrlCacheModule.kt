package app.retrospend.appcover

import com.facebook.drawee.backends.pipeline.Fresco
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Empties what React Native's Image keeps of the pictures it showed, in memory
 * and in cache/image_cache. Fresco's own call, safe while pictures are on
 * screen. It throws before React Native has set Fresco up, so a cache nobody
 * emptied never counts as empty.
 */
class UrlCacheModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RetrospendUrlCache")

    AsyncFunction("empty") {
      Fresco.getImagePipeline().clearCaches()
    }
  }
}
