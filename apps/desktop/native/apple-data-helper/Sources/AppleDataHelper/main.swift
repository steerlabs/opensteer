import AppKit
import AppleDataHelperKit
import Darwin
import Foundation
import MacOSSigning

// A write to a socket or pipe that has already closed must return EPIPE for
// the code to handle, never end the helper through SIGPIPE.
signal(SIGPIPE, SIG_IGN)

/// `Opensteer Apple Data.app`: an accessory app with no window, Dock tile or
/// menu. It is a real `NSApplication` because macOS puts its permission
/// questions in front of the person on an app's behalf.
MainActor.assumeIsolated {
  let arguments = Array(CommandLine.arguments.dropFirst())

  // A fresh process's answer about Full Disk Access, for the running helper,
  // which macOS keeps answering as of its own launch.
  if arguments == [FullDiskAccessProbes.argument] {
    try? FileHandle.standardOutput.write(
      contentsOf: Data("\(FullDiskAccessProbes().thisProcess().rawValue)\n".utf8))
    exit(EXIT_SUCCESS)
  }

  guard let rule = HelperIdentity.helperRule else { exit(EX_NOPERM) }
  if arguments == [InheritedSocketVerifier.argument] {
    exit(
      InheritedSocketVerifier.verify(rule: rule, subsystem: HelperIdentity.subsystem)
        ? EXIT_SUCCESS : EXIT_FAILURE)
  }
  if arguments == [SignedHelperReplacement.argument] {
    let prepared = SignedHelperReplacement.prepare(
      bundleIdentifier: HelperIdentity.bundleIdentifier,
      canonicalBundle: HelperIdentity.application,
      executableName: HelperIdentity.executableName, rule: rule)
    exit(prepared ? EXIT_SUCCESS : EXIT_FAILURE)
  }
  guard arguments.isEmpty else { exit(EX_USAGE) }

  let application = NSApplication.shared
  application.setActivationPolicy(.accessory)
  let delegate = HelperAppDelegate()
  application.delegate = delegate
  application.run()
}
