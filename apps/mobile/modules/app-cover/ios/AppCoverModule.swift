import ExpoModulesCore
import UIKit

/// Keeps a protected account out of the picture iOS keeps of the app for the app
/// switcher. iOS takes it once the scene has entered the background, so a plain
/// window goes over everything inside that very notification, and away before the
/// scene comes back. Nothing is covered while the app is only inactive: a system
/// prompt, Control Center, or the share sheet, the photo and file pickers and the
/// camera, which the app itself presents. JavaScript would be too late for the
/// picture.
public final class AppCoverModule: Module {
  /// Nil while the app shows no protected account.
  private var color: UIColor?
  private var cover: UIWindow?
  private var observers: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("RetrospendAppCover")

    OnCreate {
      let center = NotificationCenter.default
      // No queue: the blocks run inside the notification, on the main thread.
      self.observers = [
        center.addObserver(
          forName: UIScene.didEnterBackgroundNotification, object: nil, queue: nil
        ) { [weak self] note in
          self?.show(in: note.object as? UIWindowScene)
        },
        center.addObserver(
          forName: UIScene.willEnterForegroundNotification, object: nil, queue: nil
        ) { [weak self] _ in
          self?.hide()
        },
      ]
    }

    Function("set") { (color: UIColor?) in
      DispatchQueue.main.async {
        self.color = color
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
