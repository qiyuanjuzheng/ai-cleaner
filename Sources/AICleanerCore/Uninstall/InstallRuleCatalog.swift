#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 卸载计划的数据层级。数值越大越接近「不可恢复的用户资产」。
public enum UninstallTier: String, Codable, CaseIterable, Hashable, Sendable {
    /// 应用本体、用户级 CLI 二进制与包管理器包。
    case app
    /// 缓存、日志、临时文件与系统残留（偏好 plist、窗口恢复状态等）。
    case residual
    /// 聊天会话、任务产出等用户数据。
    case userData
    /// 配置、登录态、主数据库及客户端根目录（彻底清除）。
    case credentials
}

/// 受控的包管理器集合。命令模板固定在 `PackageManagerRunner`，规则只能选择其中之一。
public enum PackageManagerKind: String, Codable, CaseIterable, Hashable, Sendable {
    case npm, pnpm, yarn, bun, brew, pipx, uv
}

public enum BrewPackageKind: String, Codable, Hashable, Sendable {
    case formula, cask
}

/// 规则声明的包管理器包。包名在加载时校验，非法条目被丢弃。
public struct InstallPackageSpec: Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let manager: PackageManagerKind
    public let name: String
    public let brewKind: BrewPackageKind?
    public let processNames: [String]
}

public struct InstallAppSpec: Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let urls: [URL]
    public let bundleID: String?
    public let processNames: [String]
}

public struct InstallBinarySpec: Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let urls: [URL]
    public let processNames: [String]
}

public struct InstallResidueSpec: Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let url: URL
}

public struct InstallDataRootSpec: Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let url: URL
    public let tier: UninstallTier
}

/// 单个内置客户端在当前平台上解析后的安装位置声明。
public struct ClientInstallSpec: Sendable {
    public let profileID: String
    public let apps: [InstallAppSpec]
    public let packages: [InstallPackageSpec]
    public let binaries: [InstallBinarySpec]
    public let residues: [InstallResidueSpec]
    public let dataRoots: [InstallDataRootSpec]

    /// 用于运行中检测的 `.app` 路径前缀。
    public var appURLs: [URL] { apps.flatMap(\.urls) }

    public var processNames: [String] {
        let names = apps.flatMap(\.processNames) + binaries.flatMap(\.processNames) + packages.flatMap(\.processNames)
        var seen: Set<String> = []
        return names.filter { seen.insert($0).inserted }
    }

    public var hasInstallableArtifacts: Bool {
        !apps.isEmpty || !packages.isEmpty || !binaries.isEmpty
    }
}

/// 解码构建期校验过的内嵌安装规则（`rules/install/*.json`），并按平台适配器解析为具体路径。
public enum InstallRuleCatalog {
    public static func specs(for platform: any PlatformAdapter) -> [String: ClientInstallSpec] {
        let payload: String
        switch platform.platform {
        case .macos: payload = EmbeddedInstallRules.macos
        case .windows: payload = EmbeddedInstallRules.windows
        case .linux: payload = EmbeddedInstallRules.linux
        }
        do {
            let clients = try JSONDecoder().decode([RawClient].self, from: Data(payload.utf8))
            return Dictionary(clients.map { ($0.profileId, $0.resolve(platform: platform)) }, uniquingKeysWith: { first, _ in first })
        } catch {
            CoreLogger.shared.error(
                "内置安装规则解码失败",
                metadata: ["platform": .string(platform.platform.rawValue), "error": .string(String(describing: error))]
            )
            return [:]
        }
    }

    // MARK: - Raw decoding

    private struct RawPath: Decodable {
        let root: String
        let relativePath: String

        func resolve(platform: any PlatformAdapter) -> URL? {
            guard let placeholder = PathPlaceholder(rawValue: root),
                  let base = platform.resolve(placeholder) else { return nil }
            return URL(fileURLWithPath: PlatformPath.normalize(base.appendingPathComponent(relativePath)))
        }
    }

    private struct RawApp: Decodable {
        let id: String
        let displayName: String
        let paths: [RawPath]
        let bundleId: String?
        let processNames: [String]?
    }

    private struct RawPackage: Decodable {
        let id: String
        let displayName: String
        let manager: PackageManagerKind
        let name: String
        let kind: BrewPackageKind?
        let processNames: [String]?
    }

    private struct RawBinary: Decodable {
        let id: String
        let displayName: String
        let paths: [RawPath]
        let processNames: [String]?
    }

    private struct RawResidue: Decodable {
        let id: String
        let displayName: String
        let path: RawPath
    }

    private struct RawDataRoot: Decodable {
        let id: String
        let displayName: String
        let path: RawPath
        let tier: UninstallTier
    }

    private struct RawClient: Decodable {
        let profileId: String
        let apps: [RawApp]?
        let packages: [RawPackage]?
        let binaries: [RawBinary]?
        let residues: [RawResidue]?
        let dataRoots: [RawDataRoot]?

        func resolve(platform: any PlatformAdapter) -> ClientInstallSpec {
            ClientInstallSpec(
                profileID: profileId,
                apps: (apps ?? []).compactMap { app in
                    let urls = app.paths.compactMap { $0.resolve(platform: platform) }
                    guard !urls.isEmpty else { return nil }
                    return InstallAppSpec(id: app.id, displayName: app.displayName, urls: urls,
                                          bundleID: app.bundleId, processNames: app.processNames ?? [])
                },
                packages: (packages ?? []).compactMap { package in
                    // 规则包名在构建期已校验，运行期再次校验以防内嵌数据被篡改。
                    guard PackageManagerRunner.isValidPackageName(package.name) else { return nil }
                    guard (package.manager == .brew) == (package.kind != nil) else { return nil }
                    return InstallPackageSpec(id: package.id, displayName: package.displayName, manager: package.manager,
                                              name: package.name, brewKind: package.kind,
                                              processNames: package.processNames ?? [])
                },
                binaries: (binaries ?? []).compactMap { binary in
                    let urls = binary.paths.compactMap { $0.resolve(platform: platform) }
                    guard !urls.isEmpty else { return nil }
                    return InstallBinarySpec(id: binary.id, displayName: binary.displayName, urls: urls,
                                             processNames: binary.processNames ?? [])
                },
                residues: (residues ?? []).compactMap { residue in
                    residue.path.resolve(platform: platform).map {
                        InstallResidueSpec(id: residue.id, displayName: residue.displayName, url: $0)
                    }
                },
                dataRoots: (dataRoots ?? []).compactMap { root in
                    root.path.resolve(platform: platform).map {
                        InstallDataRootSpec(id: root.id, displayName: root.displayName, url: $0, tier: root.tier)
                    }
                }
            )
        }
    }
}
