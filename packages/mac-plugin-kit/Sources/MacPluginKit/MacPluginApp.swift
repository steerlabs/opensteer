import AppKit
import Darwin
import Foundation
import MacOSSigning
import OpensteerHelperWire

/// The process of one plugin: an accessory app with no window, Dock tile or menu. It is a real
/// `NSApplication` because macOS puts its permission questions in front of the person on an app's
/// behalf.
public enum MacPluginApp {
  /// Called from `main.swift`, which runs on the main thread. `tools` is the plugin's `tools.json`,
  /// exactly as its catalog document lists them.
  public static func run(tools: [UInt8], plugin: some MacPlugin) -> Never {
    MainActor.assumeIsolated { serve(tools: tools, plugin: plugin) }
  }

  @MainActor
  private static func serve(tools: [UInt8], plugin: some MacPlugin) -> Never {
    // A write to a socket or pipe that has already closed must return EPIPE for the code to
    // handle, never end the app through SIGPIPE.
    signal(SIGPIPE, SIG_IGN)
    guard CommandLine.arguments.count == 1 else { exit(EX_USAGE) }
    guard let identity = PluginAppIdentity.current, let rule = PluginAppIdentity.callerRule else {
      exit(EX_NOPERM)
    }
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let delegate = PluginAppDelegate(
      identity: identity, rule: rule,
      server: PluginServer(
        pluginId: identity.id, plugin: plugin, tools: decode(tools),
        version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0",
        ended: { exit(EXIT_SUCCESS) }))
    application.delegate = delegate
    withExtendedLifetime(delegate) { application.run() }
    exit(EXIT_SUCCESS)
  }

  /// The build embeds the file and its tests read it, so one that does not parse never ships.
  public static func decode(_ tools: [UInt8]) -> [PluginTool] {
    do {
      return try JSONCoding.decoder.decode([JSONValue].self, from: Data(tools))
        .map(PluginTool.init(definition:))
    } catch {
      preconditionFailure("Invalid embedded tool list: \(error)")
    }
  }
}

@MainActor
private final class PluginAppDelegate: NSObject, NSApplicationDelegate {
  /// How long the instance before this one has to finish going.
  private static let lockWait: TimeInterval = 5

  private let identity: PluginAppIdentity
  private let rule: PeerRule
  private let server: PluginServer
  /// Held until the process ends.
  private var instance: Int32 = -1

  init(identity: PluginAppIdentity, rule: PeerRule, server: PluginServer) {
    self.identity = identity
    self.rule = rule
    self.server = server
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    do {
      try identity.secureFolders()
      instance = try HelperInstanceLock.acquire(at: identity.instanceLock, wait: Self.lockWait)
      try server.start(
        socketURL: identity.socket,
        verifier: PeerVerifier(rule: rule, subsystem: identity.bundleIdentifier))
      Log.lifecycle.notice("Started.")
    } catch {
      Log.lifecycle.fault("The plugin's app could not start its socket; quitting.")
      exit(EXIT_FAILURE)
    }
  }

  /// Asked to go, by the Opensteer that is replacing or removing it or by the person logging out:
  /// at once when nothing is under way, and after the work that is otherwise. The process ends
  /// itself then.
  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    server.quit()
    return .terminateLater
  }
}
