import Foundation

/// Which build of the SecurityAgent plug-in a bundle holds.
///
/// The build derives it from the plug-in's own source and compiler settings, so
/// it changes only when the plug-in does. Matching on the release version
/// instead made every Opensteer update ask for administrator approval again.
/// The plug-in records its revision, and the helper records the one it expects.
public enum LockedUsePluginRevision {
  public static let infoKey = "OpensteerLockedUsePluginRevision"

  /// A lowercase SHA-256 digest, or nil when the bundle predates revisions.
  public static func read(bundleAt url: URL) -> String? {
    let info = NSDictionary(contentsOf: url.appendingPathComponent("Contents/Info.plist"))
    return validated(info?[infoKey])
  }

  public static func validated(_ value: Any?) -> String? {
    guard let revision = value as? String,
      revision.utf8.count == 64,
      revision.utf8.allSatisfy({ (0x30...0x39).contains($0) || (0x61...0x66).contains($0) })
    else { return nil }
    return revision
  }
}
