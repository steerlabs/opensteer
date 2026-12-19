// swift-tools-version: 5.9
import PackageDescription

/// `Opensteer Apple Data.app` — the only process on the Mac that holds the
/// Contacts, Calendars, Reminders, Automation and Full Disk Access grants.
///
/// Swift 5 language mode with complete strict-concurrency *diagnostics*, for
/// the reason `native/computer-use` gives: AppKit and the Apple event calls
/// here are pre-concurrency C and Objective-C APIs.
let strictConcurrency: [SwiftSetting] = [
  .unsafeFlags(["-strict-concurrency=complete"])
]

let package = Package(
  name: "AppleDataHelper",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "AppleDataHelper", targets: ["AppleDataHelper"])],
  dependencies: [
    .package(path: "../../../../packages/apple-data"),
    .package(path: "../../../../packages/macos-signing"),
  ],
  targets: [
    .target(
      name: "AppleDataHelperKit",
      dependencies: [
        .product(name: "OpensteerAppleData", package: "apple-data"),
        .product(name: "MacOSSigning", package: "macos-signing"),
      ],
      resources: [.embedInCode("Resources/apple-messages-tools.json")],
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "AppleDataHelper", dependencies: ["AppleDataHelperKit"],
      swiftSettings: strictConcurrency
    ),
    // Host-safe logic only: no grant, no Messages app, no subprocess.
    .testTarget(
      name: "AppleDataHelperTests", dependencies: ["AppleDataHelperKit"],
      swiftSettings: strictConcurrency
    ),
    // Runs the real `osascript`, so it runs only where the live tests do.
    .testTarget(
      name: "AppleDataHelperLiveTests", dependencies: ["AppleDataHelperKit"],
      swiftSettings: strictConcurrency
    ),
  ]
)
