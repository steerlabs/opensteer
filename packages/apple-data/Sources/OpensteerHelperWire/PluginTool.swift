import Foundation

/// One MCP tool of a plugin.
public struct PluginTool: Codable, Equatable, Sendable {
  public let name: String
  public let title: String
  public let description: String
  public let inputSchema: JSONValue
  public let outputSchema: JSONValue?
  public let readOnly: Bool
  /// Whether its files go to the plugin (`send`) or come from it (`receive`): the definition's
  /// `_meta["opensteer/files"]`.
  public let files: String?

  public init(
    name: String,
    title: String,
    description: String,
    inputSchema: JSONValue,
    outputSchema: JSONValue? = nil,
    readOnly: Bool,
    files: String? = nil
  ) {
    self.name = name
    self.title = title
    self.description = description
    self.inputSchema = inputSchema
    self.outputSchema = outputSchema
    self.readOnly = readOnly
    self.files = files
  }
}

/// A tool as `tools/list` says it, which is also how a plugin's `tools.json` keeps it.
extension PluginTool {
  static let filesKey = "opensteer/files"

  public init(definition: JSONValue) throws {
    struct Definition: Decodable {
      struct Annotations: Decodable { let readOnlyHint: Bool }
      let name: String
      let title: String
      let description: String
      let inputSchema: JSONValue
      let outputSchema: JSONValue?
      let annotations: Annotations
      let _meta: [String: JSONValue]?
    }
    let read = try definition.decoded(as: Definition.self)
    self.init(
      name: read.name, title: read.title, description: read.description,
      inputSchema: read.inputSchema, outputSchema: read.outputSchema,
      readOnly: read.annotations.readOnlyHint, files: read._meta?[Self.filesKey]?.stringValue)
  }

  public var definition: JSONValue {
    var entry: [String: JSONValue] = [
      "name": .string(name),
      "title": .string(title),
      "description": .string(description),
      "inputSchema": inputSchema,
      "annotations": .object(["readOnlyHint": .bool(readOnly)]),
    ]
    if let outputSchema { entry["outputSchema"] = outputSchema }
    if let files { entry["_meta"] = .object([Self.filesKey: .string(files)]) }
    return .object(entry)
  }
}
