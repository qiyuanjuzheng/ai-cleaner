// swift-tools-version: 6.0
import PackageDescription

let products: [Product] = [
    .library(name: "AICleanerCore", targets: ["AICleanerCore"]),
    .library(name: "AICleanerClientModules", targets: ["AICleanerClientModules"]),
    .library(name: "CSQLite", targets: ["CSQLite"]),
    .library(name: "AICleanerSidecarKit", targets: ["AICleanerSidecarKit"]),
    .executable(name: "aicleaner-core", targets: ["AICleanerSidecarCLI"])
]
let dependencies: [Package.Dependency] = [
    .package(url: "https://github.com/apple/swift-log.git", exact: "1.6.4")
]
let targets: [Target] = [
    .target(
        name: "CPlatformSupport",
        linkerSettings: [
            .linkedLibrary("advapi32", .when(platforms: [.windows])),
            .linkedLibrary("ole32", .when(platforms: [.windows])),
            .linkedLibrary("shell32", .when(platforms: [.windows])),
            .linkedLibrary("uuid", .when(platforms: [.windows]))
        ]
    ),
    .target(name: "CSQLite", cSettings: [
        .define("SQLITE_OMIT_LOAD_EXTENSION"),
        .define("SQLITE_ENABLE_FTS5")
    ]),
    .target(
        name: "AICleanerCore",
        dependencies: ["CPlatformSupport", "CSQLite", .product(name: "Logging", package: "swift-log")]
    ),
    // 内置 client 模块（专属层）：实现核心 `SessionActivityGuard` 契约并携带各 client 专属判定细节，
    // 与核心通用代码物理分层，核心不依赖本 target。
    .target(
        name: "AICleanerClientModules",
        dependencies: ["AICleanerCore"]
    ),
    .testTarget(name: "AICleanerCoreTests", dependencies: ["AICleanerCore", "CPlatformSupport", "CSQLite"]),
    .testTarget(name: "AICleanerClientModulesTests", dependencies: ["AICleanerClientModules", "AICleanerCore"]),
    .target(name: "AICleanerSidecarKit", dependencies: ["AICleanerCore", "AICleanerClientModules", "CPlatformSupport"],
            path: "Sources/AICleanerSidecar", exclude: ["CLI"]),
    .executableTarget(name: "AICleanerSidecarCLI", dependencies: ["AICleanerSidecarKit"],
                      path: "Sources/AICleanerSidecar/CLI"),
    .testTarget(name: "AICleanerSidecarTests", dependencies: ["AICleanerSidecarKit", "AICleanerCore"])
]

let package = Package(
    name: "AICleaner",
    defaultLocalization: "zh-Hans",
    platforms: [.macOS(.v14)],
    products: products,
    dependencies: dependencies,
    targets: targets
)
