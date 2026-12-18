import AppKit
import Darwin
import Foundation
import MacOSSigning

@MainActor
public final class HelperAppDelegate: NSObject, NSApplicationDelegate {
  private static let lockWait: TimeInterval = 5
  private var service: HelperService?
  private var instance: Int32 = -1

  public func applicationDidFinishLaunching(_ notification: Notification) {
    do {
      let root = HelperIdentity.root
      try FileManager.default.createDirectory(
        at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      guard chmod(root.path, 0o700) == 0, let rule = HelperIdentity.desktopRule else {
        throw HelperInstanceLock.Failure.unavailable
      }
      instance = try HelperInstanceLock.acquire(
        at: HelperIdentity.instanceLock, wait: Self.lockWait)
      let imessage = IMessageChannel.standard()
      // Taken over now rather than at the first send, so the record survives
      // the earlier folder being removed. A send checks again and refuses if
      // it still cannot be read.
      Task { try? await imessage.adoptEarlierRecords() }
      let service = HelperService(
        plane: .standard(), imessage: imessage, version: HelperIdentity.version,
        terminate: { NSApplication.shared.terminate(nil) })
      Task {
        await FullDiskAccessGrant.shared.whenGrantedAfterLaunch {
          Task { @MainActor in
            service.restartForGrant("Full Disk Access was granted; restarting so reads can see it.")
          }
        }
      }
      try service.start(
        socketURL: HelperIdentity.socket,
        verifier: PeerVerifier(rule: rule, subsystem: HelperIdentity.subsystem))
      self.service = service
      Log.lifecycle.notice("Opensteer Apple Data started.")
    } catch {
      Log.lifecycle.fault("The helper could not start its socket; quitting.")
      NSApplication.shared.terminate(nil)
    }
  }

  public func applicationWillTerminate(_ notification: Notification) {
    service?.stop()
    service = nil
    if instance >= 0 { Darwin.close(instance) }
  }
}
