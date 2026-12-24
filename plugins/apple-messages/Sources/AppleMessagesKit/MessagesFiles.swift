import Darwin
import Foundation
import MacPluginKit
import OpensteerAppleData

/// Files on their way between Messages and a task. They cross this app's edge in one private folder
/// of its own, `<folder>/<uuid>/<name>`, whatever a caller names: this process can read every file
/// on the Mac, so a path from outside is never opened as given, and no link on the way is followed.
struct MessagesFiles: Sendable {
  let databasePath: String
  let attachmentRoots: [URL]
  /// Where Messages reads a file it is asked to send.
  let stagingRoot: URL
  let folder: URL

  static let invalid = HelperError(.failed, "The task's private file area is unavailable. Start a task with file access and try again.")
  private static var ioFailure: HelperError {
    errno == EPERM
      ? FullDiskAccessPermission().refusal
      : HelperError(.failed, "Messages files could not be copied. Check file access and try again.")
  }

  final class Descriptor {
    let value: Int32
    init(_ value: Int32) throws {
      guard value >= 0 else {
        throw MessagesFiles.ioFailure
      }
      self.value = value
    }
    deinit { close(value) }
  }

  private static func components(_ path: String) throws -> [String] {
    guard path.hasPrefix("/"), !path.utf8.contains(0) else { throw invalid }
    let parts = path.split(separator: "/").map(String.init)
    guard !parts.contains(".."), !parts.contains(".") else { throw invalid }
    return parts
  }

  /// This user's own, and closed to everyone else.
  private static func requirePrivate(_ directory: Descriptor) throws {
    var info = stat()
    guard fstat(directory.value, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0 else { throw invalid }
  }

  private static func enter(_ name: String, in parent: Descriptor) throws -> Descriptor {
    try Descriptor(openat(parent.value, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC))
  }

  /// A file a caller put in the folder, by the path it named.
  private func given(_ path: String, in root: Descriptor) throws -> (file: Descriptor, name: String) {
    let parts = try Self.components(path)
    let own = try Self.components(folder.path)
    guard parts.count == own.count + 2, parts.starts(with: own) else { throw Self.invalid }
    let call = try Self.enter(parts[own.count], in: root)
    try Self.requirePrivate(call)
    return (try Self.regular(parts[own.count + 1], in: call), parts[own.count + 1])
  }

  private static func openDirectory(_ path: String, create: Bool = false) throws -> Descriptor {
    var current = try Descriptor(Darwin.open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC))
    for part in try components(path) {
      if create && mkdirat(current.value, part, 0o700) != 0 && errno != EEXIST { throw ioFailure }
      current = try enter(part, in: current)
    }
    return current
  }

  /// Names this app is given or makes stay under 240 bytes; a file already on disk may use NAME_MAX.
  static func validName(_ name: String, maxBytes: Int = 240) -> Bool {
    !name.isEmpty && name != "." && name != ".." && !name.contains("/") && !name.contains("\\")
      && !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
      && name.utf8.count <= maxBytes
  }

  private static func safeName(_ name: String) -> String {
    let cleaned = String(String.UnicodeScalarView(name.unicodeScalars.map {
      CharacterSet.controlCharacters.contains($0) || $0 == "/" || $0 == "\\" ? UnicodeScalar(95)! : $0
    }).prefix(100))
    return validName(cleaned) && cleaned.utf8.count <= 180 ? cleaned : "attachment"
  }

  private static func regular(_ name: String, in directory: Descriptor, maxBytes: Int = 240) throws -> Descriptor {
    guard validName(name, maxBytes: maxBytes) else { throw invalid }
    let file = try Descriptor(openat(directory.value, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC))
    var info = stat()
    guard fstat(file.value, &info) == 0, info.st_mode & S_IFMT == S_IFREG else { throw invalid }
    return file
  }

  private static func copy(_ source: Descriptor, name: String, to directory: Descriptor, budget: WorkBudget) throws -> Int64 {
    let target = try Descriptor(openat(directory.value, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600))
    var success = false
    defer { if !success { unlinkat(directory.value, name, 0) } }
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    var total: Int64 = 0
    while true {
      try budget.check()
      let count = Darwin.read(source.value, &buffer, buffer.count)
      if count == 0 { break }
      if count < 0 { if errno == EINTR { continue }; throw ioFailure }
      try buffer.withUnsafeBytes { bytes in
        var offset = 0
        while offset < count {
          let written = Darwin.write(target.value, bytes.baseAddress!.advanced(by: offset), count - offset)
          if written < 0 { if errno == EINTR { continue }; throw ioFailure }
          guard written > 0 else { throw ioFailure }
          offset += written
        }
      }
      total += Int64(count)
      guard total <= 2 * 1024 * 1024 * 1024 else { throw ioFailure }
    }
    success = true
    return total
  }

  func export(_ id: String, budget: WorkBudget = .unlimited) throws -> JSONValue {
    let database = try MessagesDatabase.open(databasePath)
    guard let row = try database.rows("SELECT filename, mime_type, transfer_name FROM attachment WHERE guid = ?", [.text(id)]).first,
      let filename = row.text(0) else { throw missing }
    let path = (filename as NSString).expandingTildeInPath
    let parts = try Self.components(path)
    guard let root = try attachmentRoots.first(where: { parts.starts(with: try Self.components($0.path)) }) else {
      throw HelperError(.failed, "That attachment is outside the Messages attachment area.")
    }
    let suffix = Array(parts.dropFirst(try Self.components(root.path).count))
    guard let leaf = suffix.last else { throw missing }
    let source: Descriptor
    do {
      var parent = try Self.openDirectory(root.path)
      for part in suffix.dropLast() {
        parent = try Self.enter(part, in: parent)
      }
      source = try Self.regular(leaf, in: parent, maxBytes: Int(NAME_MAX))
    } catch let error as HelperError {
      if error.code == .permissionRequired { throw error }
      throw missing
    }
    let name = Self.safeName(DataText.present(row.text(2)) ?? leaf)
    let own = try Self.openDirectory(folder.path, create: true)
    try Self.requirePrivate(own)
    try Self.prune(own)
    let call = UUID().uuidString
    guard mkdirat(own.value, call, 0o700) == 0 else { throw Self.ioFailure }
    let size = try Self.copy(source, name: name, to: try Self.enter(call, in: own), budget: budget)
    let file = folder.appendingPathComponent(call).appendingPathComponent(name)
    return .object(["file": .string(file.path), "name": .string(name), "mediaType": .string(DataText.present(row.text(1)) ?? "application/octet-stream"), "sizeBytes": .number(Double(size))])
  }

  /// Copies of the files at `paths`, all of them in `folder`, where Messages can read them.
  func stage(_ paths: [String], budget: WorkBudget = .unlimited) throws -> [String] {
    guard !paths.isEmpty else { return [] }
    let own = try Self.openDirectory(folder.path)
    try Self.requirePrivate(own)
    let sources = try paths.map { try given($0, in: own) }
    let root = try Self.openDirectory(stagingRoot.path, create: true)
    try Self.requirePrivate(root)
    try Self.prune(root)
    let unique = UUID().uuidString
    guard mkdirat(root.value, unique, 0o700) == 0 else { throw Self.ioFailure }
    let destination = try Self.enter(unique, in: root)
    // Nothing has been sent yet, so a partly staged send leaves no copies behind.
    do {
      return try stageEach(sources, unique: unique, into: destination, budget: budget)
    } catch {
      try? Self.removeTree(unique, in: root, depth: 2)
      throw error
    }
  }

  private func stageEach(
    _ sources: [(file: Descriptor, name: String)], unique: String, into destination: Descriptor, budget: WorkBudget
  ) throws -> [String] {
    try sources.enumerated().map { index, source in
      let folder = String(index)
      guard mkdirat(destination.value, folder, 0o700) == 0 else { throw Self.ioFailure }
      _ = try Self.copy(source.file, name: source.name, to: try Self.enter(folder, in: destination), budget: budget)
      return stagingRoot.appendingPathComponent(unique).appendingPathComponent(folder)
        .appendingPathComponent(source.name).path
    }
  }

  private static func prune(_ root: Descriptor) throws {
    guard let stream = fdopendir(dup(root.value)) else { throw ioFailure }
    defer { closedir(stream) }
    while let entry = readdir(stream) {
      let name = withUnsafePointer(to: &entry.pointee.d_name) {
        $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXNAMLEN) + 1) { String(cString: $0) }
      }
      guard UUID(uuidString: name) != nil else { continue }
      var info = stat()
      guard fstatat(root.value, name, &info, AT_SYMLINK_NOFOLLOW) == 0,
        info.st_mode & S_IFMT == S_IFDIR, Date().timeIntervalSince1970 - Double(info.st_mtimespec.tv_sec) > 86_400 else { continue }
      try removeTree(name, in: root, depth: 2)
    }
  }

  /// A staged send is `<uuid>/<index>/<file>` and a given file `<uuid>/<file>`, so nothing deeper is
  /// ever followed.
  private static func removeTree(_ name: String, in parent: Descriptor, depth: Int) throws {
    let child = try enter(name, in: parent)
    guard let entries = fdopendir(dup(child.value)) else { throw ioFailure }
    var leaves: [String] = []
    while let entry = readdir(entries) {
      let leaf = withUnsafePointer(to: &entry.pointee.d_name) {
        $0.withMemoryRebound(to: CChar.self, capacity: Int(MAXNAMLEN) + 1) { String(cString: $0) }
      }
      if leaf != "." && leaf != ".." { leaves.append(leaf) }
    }
    closedir(entries)
    for leaf in leaves {
      var info = stat()
      guard fstatat(child.value, leaf, &info, AT_SYMLINK_NOFOLLOW) == 0 else { continue }
      if info.st_mode & S_IFMT == S_IFDIR {
        if depth > 1 { try removeTree(leaf, in: child, depth: depth - 1) }
      } else {
        unlinkat(child.value, leaf, 0)
      }
    }
    unlinkat(parent.value, name, AT_REMOVEDIR)
  }

  private var missing: HelperError { HelperError(.failed, "That attachment is not on this Mac. Download it in Messages and try again.") }
}
