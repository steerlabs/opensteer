/// A field the catalog always names, written `null` when there is nothing.
/// Swift's own encoding leaves a nil field out, and the Host holds every
/// answer to the catalog's schema, where a missing key is a different shape.
@propertyWrapper
public struct Nullable<Value: Encodable & Sendable & Equatable>: Encodable, Sendable, Equatable {
  public var wrappedValue: Value?

  public init(wrappedValue: Value?) {
    self.wrappedValue = wrappedValue
  }

  public func encode(to encoder: any Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(wrappedValue)
  }
}
