import ExpoModulesCore
import UIKit
import UserNotifications

public final class NotificationPreviewModule: Module {
  private var sending = UIBackgroundTaskIdentifier.invalid

  private func endSend(expired: Bool) {
    let center = UNUserNotificationCenter.current()
    let id = "opensteer.pending-send"
    if expired {
      let notice = UNMutableNotificationContent()
      notice.body = "Message not sent yet. Open Opensteer to finish sending."
      center.add(UNNotificationRequest(identifier: id, content: notice, trigger: nil),
                 withCompletionHandler: nil)
    } else {
      center.removePendingNotificationRequests(withIdentifiers: [id])
      center.removeDeliveredNotifications(withIdentifiers: [id])
    }
    let task = sending
    sending = .invalid
    if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
  }

  private let store = PreviewKeyStore()
  public func definition() -> ModuleDefinition {
    Name("OpensteerNotificationPreview")
    Constants(["notificationPreviewVersion": 1])
    AsyncFunction("backgroundSend") { (active: Bool) in
      if !active { self.endSend(expired: false); return }
      guard self.sending == .invalid else { return }
      self.sending = UIApplication.shared.beginBackgroundTask(withName: "Opensteer send") {
        self.endSend(expired: true)
      }
      if self.sending == .invalid { self.endSend(expired: true) }
    }.runOnQueue(.main)
    AsyncFunction("prepare") { try self.store.prepare() }
    AsyncFunction("key") { (deployment: String) in
      let record = try self.store.key(deployment)
      return ["keyId": record["keyId"]!, "key": record["key"]!]
    }
    AsyncFunction("erase") { (deployment: String?) in try self.store.erase(deployment) }
  }
}
