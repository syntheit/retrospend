import ExpoModulesCore

/// Empties what iOS kept of this app's requests on disk. Versions before the
/// server answered `no-store` left sign-in answers and figures there. Only the
/// entries go; the cache keeps its size, so pictures are kept as before.
public final class UrlCacheModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RetrospendUrlCache")

    AsyncFunction("empty") {
      URLCache.shared.removeAllCachedResponses()
    }
  }
}
