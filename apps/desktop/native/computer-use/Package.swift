// swift-tools-version: 5.9
import PackageDescription

/// `Opensteer Computer Use.app` — the only process on the Mac that holds the
/// Accessibility and Screen Recording grants.
///
/// The helper is signed as one executable. Its designated requirement is what
/// the desktop app trusts, so it links only the wire values it shares with the
/// plugins that are Mac apps, never the providers that read the person's data.
///
/// Swift 5 language mode with complete strict-concurrency *diagnostics*: the
/// AppKit, Accessibility and CoreGraphics surfaces this helper lives on are
/// pre-concurrency C APIs, so Swift 6 mode turns their unavoidable global state
/// into errors. The warnings still hold the Swift code to the same rule.
let strictConcurrency: [SwiftSetting] = [
  .unsafeFlags(["-strict-concurrency=complete"])
]

let package = Package(
  name: "ComputerUse",
  platforms: [.macOS(.v14)],
  products: [
    .library(name: "LockedUseCore", targets: ["LockedUseCore"]),
    .library(name: "ComputerUseCore", targets: ["ComputerUseCore"]),
    .executable(name: "ComputerUseHelper", targets: ["ComputerUseHelper"]),
    .executable(name: "LockedUseGuardian", targets: ["LockedUseGuardian"]),
    .executable(name: "LockedUseInstaller", targets: ["LockedUseInstaller"]),
    .executable(name: "LockedUseInstallerTool", targets: ["LockedUseInstallerTool"]),
    .executable(name: "PeerVerificationFixture", targets: ["PeerVerificationFixture"]),
  ],
  dependencies: [.package(path: "../../../../packages/apple-data"), .package(path: "../../../../packages/macos-signing")],
  targets: [
    // No AppKit, SecurityAgent ABI or system mutation: policy shared by the
    // user service, guardian and privileged installer, and host-safe to test.
    .target(
      name: "LockedUseCore",
      path: "Sources/ComputerUseCore/LockedUse",
      swiftSettings: strictConcurrency
    ),
    .target(
      name: "AuthorizationExecuteShim",
      path: "Sources/AuthorizationExecuteShim",
      publicHeadersPath: "include"
    ),
    .target(
      name: "ComputerUseCore",
      dependencies: ["LockedUseCore", .product(name: "OpensteerHelperWire", package: "apple-data"), .product(name: "MacOSSigning", package: "macos-signing")],
      path: "Sources/ComputerUseCore",
      exclude: ["LockedUse"],
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "ComputerUseHelper",
      dependencies: ["ComputerUseCore"],
      path: "Sources/ComputerUseHelper",
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "LockedUseGuardian",
      dependencies: ["LockedUseCore", .product(name: "MacOSSigning", package: "macos-signing")],
      path: "Sources/LockedUseGuardian",
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "LockedUseInstaller",
      dependencies: ["AuthorizationExecuteShim", .product(name: "MacOSSigning", package: "macos-signing")],
      path: "Sources/LockedUseInstaller",
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "LockedUseInstallerTool",
      dependencies: ["LockedUseCore", .product(name: "MacOSSigning", package: "macos-signing")],
      path: "Sources/LockedUseInstallerTool",
      swiftSettings: strictConcurrency
    ),
    .target(
      name: "ComputerUseTestSupport",
      dependencies: ["ComputerUseCore"],
      path: "Tests/ComputerUseTestSupport",
      swiftSettings: strictConcurrency
    ),
    .executableTarget(
      name: "PeerVerificationFixture",
      dependencies: ["ComputerUseCore", .product(name: "MacOSSigning", package: "macos-signing")],
      path: "Tests/Fixtures/PeerVerification",
      swiftSettings: strictConcurrency
    ),
    // Host-safe logic only: no windows, live AX/input, activation or subprocess automation.
    .testTarget(
      name: "ComputerUseCoreTests",
      dependencies: ["ComputerUseCore", "LockedUseCore", "ComputerUseTestSupport", .product(name: "OpensteerHelperWire", package: "apple-data")],
      path: "Tests/ComputerUseCoreTests",
      swiftSettings: strictConcurrency
    ),
    // Window-server, AppKit window, live process, focus and input tests run only in the VM.
    .testTarget(
      name: "ComputerUseLiveTests",
      dependencies: ["ComputerUseCore", "ComputerUseTestSupport", .product(name: "OpensteerHelperWire", package: "apple-data")],
      path: "Tests/ComputerUseLiveTests",
      swiftSettings: strictConcurrency
    ),
  ]
)
