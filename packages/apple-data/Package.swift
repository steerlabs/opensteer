// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "OpensteerAppleData",
  platforms: [.macOS(.v14), .iOS("16.4")],
  products: [
    .library(name: "OpensteerAppleData", targets: ["OpensteerAppleData"]),
    .library(name: "OpensteerHelperWire", targets: ["OpensteerHelperWire"]),
  ],
  targets: [
    // What every helper's wire is made of, and nothing that reads the person's data: Opensteer
    // Computer Use links this alone, so the app holding the screen grants has no provider in it.
    .target(name: "OpensteerHelperWire", path: "Sources/OpensteerHelperWire"),
    .target(
      name: "OpensteerAppleData",
      dependencies: ["OpensteerHelperWire"],
      path: "Sources/OpensteerAppleData",
      resources: [
        .embedInCode("Resources/contracts.json"),
        .embedInCode("Resources/tools.json"),
      ]
    ),
    .testTarget(name: "OpensteerAppleDataTests", dependencies: ["OpensteerAppleData"]),
  ]
)
