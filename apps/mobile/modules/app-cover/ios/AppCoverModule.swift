import ExpoModulesCore
import UIKit

/// Keeps a protected account, and any secret on screen, out of the picture iOS
/// keeps of the app for the app switcher. A plain window goes over everything,
/// inside the very notification: JavaScript would be too late for the picture.
///
/// iOS takes the picture once the scene has entered the background, so a
/// protected account is covered from there until the scene comes back, and not
/// while the app is only inactive (a system prompt, Control Center). With a
/// secret on screen the cover is up from the moment the scene stops being active
/// until it is active again, so the switcher's live card has none of it either.
/// The one exception is a share sheet or a file picker the app itself presents,
/// where the person saves the key: that is covered from the background on.
public final class AppCoverModule: Module {
  /// Nil while there is nothing to cover.
  private var color: UIColor?
  private var hasSecret = false
  private var cover: UIWindow?
  private var observers: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("RetrospendAppCover")

    OnCreate {
      // No queue: the blocks run inside the notification, on the main thread.
      func on(_ name: Notification.Name, _ run: @escaping (UIWindowScene?) -> Void) {
        self.observers.append(
          NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
            run(note.object as? UIWindowScene)
          })
      }
      on(UIScene.willDeactivateNotification) { [weak self] scene in
        guard let self, self.hasSecret, !self.isSharing(in: scene) else { return }
        self.show(in: scene)
      }
      on(UIScene.didEnterBackgroundNotification) { [weak self] scene in
        self?.show(in: scene)
      }
      on(UIScene.willEnterForegroundNotification) { [weak self] _ in
        guard let self, !self.hasSecret else { return }
        self.hide()
      }
      on(UIScene.didActivateNotification) { [weak self] _ in
        self?.hide()
      }
    }

    Function("set") { (color: UIColor?, secret: Bool) in
      DispatchQueue.main.async {
        self.color = color
        self.hasSecret = color != nil && secret
        if color == nil {
          self.hide()
        } else {
          self.cover?.backgroundColor = color
        }
      }
    }

    OnDestroy {
      for observer in self.observers { NotificationCenter.default.removeObserver(observer) }
      self.observers = []
      DispatchQueue.main.async { self.hide() }
    }
  }

  /// Whether the app shows a share sheet or a file picker of the system's.
  private func isSharing(in scene: UIWindowScene?) -> Bool {
    for window in scene?.windows ?? [] {
      var top = window.rootViewController
      while let next = top?.presentedViewController { top = next }
      if top is UIActivityViewController || top is UIDocumentPickerViewController { return true }
    }
    return false
  }

  private func show(in scene: UIWindowScene?) {
    guard let color, let scene, cover == nil else { return }
    let window = UIWindow(windowScene: scene)
    // Over the app's own sheets and alerts too.
    window.windowLevel = .alert + 1
    window.backgroundColor = color
    window.rootViewController = UIViewController()
    // Shown, and never the key window: the keyboard's focus stays where it is.
    window.isHidden = false
    cover = window
  }

  private func hide() {
    cover?.isHidden = true
    cover = nil
  }
}
