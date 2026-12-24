import Darwin
import Foundation
import MacOSSigning

/// What Opensteer's desktop app asks macOS about the apps it starts for plugins. It is sealed inside
/// Opensteer.app, so nothing that can write where those apps are installed can change it, and it
/// takes the requirement from its own signature: only an identifier is ever said to it.
///
///     … verify-peer <bundle identifier> <build>   the other end of descriptor 3 is that build of it
///     … quit <bundle identifier>                  every running copy, of any build, politely
private let subsystem = "com.opensteer.plugin-app-guard"
/// An app asked to go finishes what is under way first.
private let quitTimeout: TimeInterval = 20
/// What served the Apple plugins before they were apps (`takeover.ts`). Nothing takes its place while
/// any copy runs, one whose files were changed since included: nobody can vouch for that one.
private let earlierHelpers: Set<String> = ["com.opensteer.computer-use", "com.opensteer.data"]

private func rule(for identifier: String, build: String? = nil) -> PeerRule? {
  guard identifier.hasPrefix("com.opensteer.plugin.") || earlierHelpers.contains(identifier) else {
    return nil
  }
  #if OPENSTEER_DEV_TRUST
    let requirement = MacCodeIdentity.named([identifier], build: build)
  #else
    let requirement = MacCodeIdentity.requirement(
      teamId: MacCodeIdentity.ownTeamId(), identifiers: [identifier], build: build)
  #endif
  return requirement.map(PeerRule.codeRequirement)
}

MainActor.assumeIsolated {
  let arguments = Array(CommandLine.arguments.dropFirst())
  switch (arguments.first, arguments.count) {
  case ("verify-peer", 3):
    guard let rule = rule(for: arguments[1], build: arguments[2]) else { exit(EX_NOPERM) }
    exit(
      InheritedSocketVerifier.verify(rule: rule, subsystem: subsystem)
        ? EXIT_SUCCESS : EXIT_FAILURE)
  case ("quit", 2):
    guard let rule = rule(for: arguments[1]) else { exit(EX_NOPERM) }
    exit(
      SignedHelperReplacement.quit(
        bundleIdentifier: arguments[1], rule: rule,
        leavingNone: earlierHelpers.contains(arguments[1]), timeout: quitTimeout)
        ? EXIT_SUCCESS : EXIT_FAILURE)
  default:
    exit(EX_USAGE)
  }
}
