// swift-tools-version:6.3
import PackageDescription

let settings: [SwiftSetting] = [
  .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
  .enableUpcomingFeature("InternalImportsByDefault"),
]

// Embedded Swift keeps the Unicode tables that strings need in a separate library.
let linker: [LinkerSetting] = [.linkedLibrary("swiftUnicodeDataTables")]

let package = Package(
  name: "notification-worker",
  platforms: [.macOS(.v15)],
  products: [
    .executable(name: "NotificationWorker", targets: ["NotificationWorker"]),
    .executable(name: "TestHarness", targets: ["TestHarness"]),
  ],
  dependencies: [
    .package(url: "https://github.com/swiftwasm/JavaScriptKit.git", from: "0.66.0"),
    .package(url: "https://github.com/swift-cloudflare/swift-cloudflare-workers.git", from: "0.9.0"),
    .package(url: "https://github.com/zunda-pixel/swift-webcrypto.git", from: "0.1.1"),
  ],
  targets: [
    .target(
      name: "NotificationCore",
      dependencies: [
        .product(name: "JavaScriptKit", package: "JavaScriptKit"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
        .product(name: "WebCrypto", package: "swift-webcrypto"),
      ],
      swiftSettings: settings
    ),
    .executableTarget(
      name: "NotificationWorker",
      dependencies: [
        .target(name: "NotificationCore"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
      ],
      swiftSettings: settings,
      linkerSettings: linker),
    // Exposes internals to vitest. A separate product keeps these hooks out of the deployed Wasm.
    .executableTarget(
      name: "TestHarness",
      dependencies: [
        .target(name: "NotificationCore"),
        .product(name: "CloudflareWorkers", package: "swift-cloudflare-workers"),
        .product(name: "JavaScriptKit", package: "JavaScriptKit"),
      ],
      swiftSettings: settings,
      linkerSettings: linker),
  ]
)
