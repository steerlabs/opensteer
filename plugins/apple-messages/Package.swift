// swift-tools-version: 5.9
import PackageDescription

/// Swift 5 language mode with complete strict-concurrency *diagnostics*: AppKit and the Apple event
/// calls here are pre-concurrency C and Objective-C APIs.
let strictConcurrency: [SwiftSetting] = [.unsafeFlags(["-strict-concurrency=complete"])]

let package = Package(
  name: "AppleMessages",
  platforms: [.macOS(.v14)],
  dependencies: [
    .package(path: "../../packages/apple-data"),
    .package(path: "../../packages/mac-plugin-kit"),
  ],
  targets: [
    .target(
      name: "AppleMessagesKit",
      dependencies: [
        .product(name: "MacPluginKit", package: "mac-plugin-kit"),
        .product(name: "OpensteerAppleData", package: "apple-data"),
      ],
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "AppleMessages",
      dependencies: ["AppleMessagesKit"],
      path: "Sources/App",
      resources: [.embedInCode("tools.json")]
    ),
    // Host-safe logic only: no permission, no Messages app, no subprocess.
    .testTarget(
      name: "AppleMessagesTests", dependencies: ["AppleMessagesKit"],
      swiftSettings: strictConcurrency
    ),
    // Runs the real `osascript`, so it runs only where the live tests do.
    .testTarget(
      name: "AppleMessagesLiveTests", dependencies: ["AppleMessagesKit"],
      swiftSettings: strictConcurrency
    ),
  ]
)
