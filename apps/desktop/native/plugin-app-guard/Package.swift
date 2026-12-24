// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "PluginAppGuard",
  platforms: [.macOS(.v14)],
  products: [.executable(name: "PluginAppGuard", targets: ["PluginAppGuard"])],
  dependencies: [.package(path: "../../../../packages/macos-signing")],
  targets: [
    .executableTarget(
      name: "PluginAppGuard",
      dependencies: [.product(name: "MacOSSigning", package: "macos-signing")])
  ]
)
