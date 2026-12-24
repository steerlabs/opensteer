import XCTest

@testable import OpensteerAppleData

final class DataArgumentsTests: XCTestCase {
  private struct Arguments: Decodable {
    struct Person: Decodable { let address: String }
    enum Service: String, Decodable { case imessage, sms }
    let title: String
    let to: Person
    let limit: Int?
    let service: Service?
    let files: [String]?
  }

  private func refusal(_ change: (inout [String: JSONValue]) -> Void) -> String? {
    var arguments: [String: JSONValue] = [
      "title": .string("Lunch"), "to": .object(["address": .string("a@example.com")]),
    ]
    change(&arguments)
    do {
      _ = try DataArguments.decode(Arguments.self, from: arguments)
      return nil
    } catch {
      return (error as? PluginArgumentsError)?.message ?? "\(error)"
    }
  }

  func testAnArgumentThatIsMissingOrWrongIsNamed() {
    XCTAssertNil(refusal { _ in })
    XCTAssertEqual(refusal { $0["title"] = nil }, "title is required.")
    XCTAssertEqual(refusal { $0["title"] = .null }, "title is required.")
    XCTAssertEqual(refusal { $0["to"] = .object([:]) }, "to.address is required.")
    XCTAssertEqual(
      refusal { $0["limit"] = .string("ten") }, "limit is not the kind of value this tool takes.")
    XCTAssertEqual(
      refusal { $0["files"] = .array([.string("a"), .number(1)]) },
      "files[1] is not the kind of value this tool takes.")
    XCTAssertEqual(
      refusal { $0["service"] = .string("fax") }, "service is not a value this tool takes.")
  }

  /// A tool's own argument, as an agent leaves it out.
  func testEveryRequiredArgumentOfAToolIsAskedForByName() {
    XCTAssertThrowsError(
      try DataArguments.decode(CreateEventArguments.self, from: ["start": .string("2026-10-01")])
    ) { error in
      XCTAssertEqual((error as? PluginArgumentsError)?.message.hasSuffix(" is required."), true)
    }
  }
}
