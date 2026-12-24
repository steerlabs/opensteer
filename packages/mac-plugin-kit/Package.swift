// swift-tools-version: 5.9
import PackageDescription

/// What every Opensteer plugin that is a Mac app is made of. An app brings its tools, the macOS
/// permissions it uses and the work; the kit brings the process around them.
///
/// Swift 5 language mode with complete strict-concurrency *diagnostics*: AppKit, EventKit and
/// Contacts are pre-concurrency Objective-C APIs.
let strictConcurrency: [SwiftSetting] = [.unsafeFlags(["-strict-concurrency=complete"])]

let package = Package(
  name: "MacPluginKit",
  platforms: [.macOS(.v14)],
  products: [.library(name: "MacPluginKit", targets: ["MacPluginKit"])],
  dependencies: [.package(path: "../apple-data"), .package(path: "../macos-signing")],
  targets: [
    .target(
      name: "MacPluginKit",
      dependencies: [
        .product(name: "OpensteerHelperWire", package: "apple-data"),
        .product(name: "MacOSSigning", package: "macos-signing"),
      ],
      swiftSettings: strictConcurrency
    ),
    .testTarget(
      name: "MacPluginKitTests", dependencies: ["MacPluginKit"], swiftSettings: strictConcurrency),
  ]
)
