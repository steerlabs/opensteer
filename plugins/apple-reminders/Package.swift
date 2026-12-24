// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "AppleReminders",
  platforms: [.macOS(.v14)],
  dependencies: [
    .package(path: "../../packages/apple-data"),
    .package(path: "../../packages/mac-plugin-kit"),
  ],
  targets: [
    .executableTarget(
      name: "AppleReminders",
      dependencies: [
        .product(name: "MacPluginKit", package: "mac-plugin-kit"),
        .product(name: "OpensteerAppleData", package: "apple-data"),
      ],
      path: "Sources/App",
      resources: [.embedInCode("tools.json")]
    )
  ]
)
