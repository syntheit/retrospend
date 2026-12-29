import ExpoModulesCore
import Foundation

/// Small texts that stay on this very phone and out of its backups. A phone that
/// is put back to a backup of its own gets the app's stores back as they were,
/// and nothing of this, which tells it that its stores are old.
///
/// The flag is on the folder: a file that is written anew loses its own. Apple
/// calls it guidance, so a build is tried on a real phone.
public final class ThisPhoneModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RetrospendThisPhone")

    AsyncFunction("get") { (name: String) -> String? in
      let file = try Self.folder().appendingPathComponent(name)
      guard FileManager.default.fileExists(atPath: file.path) else { return nil }
      return try String(contentsOf: file, encoding: .utf8)
    }

    AsyncFunction("set") { (name: String, text: String) in
      let file = try Self.folder().appendingPathComponent(name)
      // Readable after the first unlock, as the stores are: a background task syncs too.
      try Data(text.utf8).write(
        to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    AsyncFunction("clear") {
      let folder = try Self.folder()
      for file in try FileManager.default.contentsOfDirectory(
        at: folder, includingPropertiesForKeys: nil)
      {
        try FileManager.default.removeItem(at: file)
      }
    }
  }

  /// Made when it is not there, and marked on every use.
  private static func folder() throws -> URL {
    let files = FileManager.default
    let support = try files.url(
      for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    var folder = support.appendingPathComponent("this-phone", isDirectory: true)
    try files.createDirectory(at: folder, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try folder.setResourceValues(values)
    return folder
  }
}
