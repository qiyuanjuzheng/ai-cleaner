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
    private static let macOSClients = decodeClients(EmbeddedInstallRules.macos)
    private static let windowsClients = decodeClients(EmbeddedInstallRules.windows)
    private static let linuxClients = decodeClients(EmbeddedInstallRules.linux)

    private static func decodeClients(_ payload: String) -> Result<[RawClient], Error> {
        Result { try JSONDecoder().decode([RawClient].self, from: Data(payload.utf8)) }
    }

    public static func specs(for platform: any PlatformAdapter) -> [String: ClientInstallSpec] {
        let decoded = switch platform.platform {
        case .macos: macOSClients
        case .windows: windowsClients
        case .linux: linuxClients
        }
        do {
            let clients = try decoded.get()
            return Dictionary(
                clients.compactMap { client -> (String, ClientInstallSpec)? in
                    guard let profileId = client.profileId else { return nil }
                    return (profileId, client.resolve(profileID: profileId, platform: platform))
                },
                uniquingKeysWith: { first, _ in first }
            )
        } catch {
            CoreLogger.shared.error(
                "内置安装规则解码失败",
                metadata: ["platform": .string(platform.platform.rawValue), "error": .string(String(describing: error))]
            )
            return [:]
        }
    }

    /// 解码并校验插件清单中的单平台 `uninstall` 配置，复用与内置规则相同的路径占位符与包名白名单校验。
    public static func decodePluginSpec(
        profileID: String,
        from rawData: Data,
        platform: any PlatformAdapter
    ) throws -> ClientInstallSpec {
        let raw = try JSONDecoder().decode(RawClient.self, from: rawData)
        return raw.resolve(profileID: profileID, platform: platform, enforcePluginConstraints: true)
    }

    // MARK: - Raw decoding

    private struct RawPath: Decodable {
        let root: String
        let relativePath: String

        private enum CodingKeys: String, CodingKey {
            case root
            case relativePath
        }

        init(from decoder: Decoder) throws {
            if let single = try? decoder.singleValueContainer(),
               let rawString = try? single.decode(String.self) {
                if let parsed = Self.parsePlaceholderPath(rawString) {
                    self.root = parsed.root
                    self.relativePath = parsed.relativePath
                } else {
                    self.root = ""
                    self.relativePath = ""
                }
                return
            }
            let container = try decoder.container(keyedBy: CodingKeys.self)
            self.root = try container.decode(String.self, forKey: .root)
            self.relativePath = try container.decode(String.self, forKey: .relativePath)
        }

        func resolve(platform: any PlatformAdapter) -> URL? {
            guard !root.isEmpty,
                  let placeholder = PathPlaceholder(rawValue: root),
                  let base = platform.resolve(placeholder),
                  Self.isSafeInstallRelativePath(relativePath, platform: platform.platform) else {
                return nil
            }
            return URL(fileURLWithPath: PlatformPath.normalize(base.appendingPathComponent(relativePath)))
        }

        private static func parsePlaceholderPath(_ raw: String) -> (root: String, relativePath: String)? {
            guard raw.hasPrefix("{"),
                  let closeIndex = raw.firstIndex(of: "}") else {
                return nil
            }
            let rootStart = raw.index(after: raw.startIndex)
            let rootSlice = raw[rootStart..<closeIndex]
            guard !rootSlice.isEmpty,
                  rootSlice.utf8.allSatisfy({ ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) }) else {
                return nil
            }
            let afterBrace = raw.index(after: closeIndex)
            guard afterBrace < raw.endIndex, raw[afterBrace] == "/" else {
                return nil
            }
            let relStart = raw.index(after: afterBrace)
            guard relStart < raw.endIndex else {
                return nil
            }
            return (String(rootSlice), String(raw[relStart...]))
        }

        private static func isSafeInstallRelativePath(_ relativePath: String, platform: PlatformKind) -> Bool {
            guard !relativePath.isEmpty else { return false }
            let components = relativePath.split(separator: "/", omittingEmptySubsequences: false)
            guard !components.isEmpty else { return false }
            for component in components {
                if component.isEmpty || component == "." || component == ".." {
                    return false
                }
                for byte in component.utf8 {
                    if byte < 0x20 || byte == 0x7E || byte == 0x5C || byte == 0x7B || byte == 0x7D || byte == 0x3A || byte == 0x2A {
                        // Control chars, '~', '\\', '{', '}', ':', '*'
                        return false
                    }
                }
                if platform == .windows {
                    if component.hasSuffix(" ") || component.hasSuffix(".") {
                        return false
                    }
                    for byte in component.utf8 {
                        if byte == 0x3F || byte == 0x3C || byte == 0x3E || byte == 0x7C || byte == 0x22 {
                            // '?', '<', '>', '|', '"'
                            return false
                        }
                    }
                }
            }
            return true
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
        let profileId: String?
        let apps: [RawApp]?
        let packages: [RawPackage]?
        let binaries: [RawBinary]?
        let residues: [RawResidue]?
        let dataRoots: [RawDataRoot]?

        private static func isValidEntryID(_ id: String) -> Bool {
            let bytes = Array(id.utf8)
            guard !bytes.isEmpty else { return false }
            let first = bytes[0]
            guard (first >= 0x61 && first <= 0x7A) || (first >= 0x30 && first <= 0x39) else { return false }
            for byte in bytes.dropFirst() {
                let ok = (byte >= 0x61 && byte <= 0x7A) || (byte >= 0x30 && byte <= 0x39) || byte == 0x2D
                if !ok { return false }
            }
            return true
        }

        func resolve(
            profileID: String,
            platform: any PlatformAdapter,
            enforcePluginConstraints: Bool = false
        ) -> ClientInstallSpec {
            var seenIDs: Set<String> = []

            func claim(_ id: String, displayName: String) -> Bool {
                guard !id.isEmpty, !displayName.isEmpty else { return false }
                if enforcePluginConstraints && !Self.isValidEntryID(id) {
                    return false
                }
                return seenIDs.insert(id).inserted
            }

            let resolvedApps: [InstallAppSpec] = (apps ?? []).compactMap { app in
                let urls = app.paths.compactMap { rawPath -> URL? in
                    if platform.platform == .macos && !rawPath.relativePath.hasSuffix(".app") {
                        return nil
                    }
                    return rawPath.resolve(platform: platform)
                }
                guard !urls.isEmpty, claim(app.id, displayName: app.displayName) else { return nil }
                return InstallAppSpec(
                    id: app.id,
                    displayName: app.displayName,
                    urls: urls,
                    bundleID: app.bundleId,
                    processNames: app.processNames ?? []
                )
            }

            let resolvedPackages: [InstallPackageSpec] = (packages ?? []).compactMap { package in
                // 规则包名在构建期已校验，运行期再次校验以防内嵌数据或插件清单被篡改。
                guard PackageManagerRunner.isValidPackageName(package.name) else { return nil }
                guard (package.manager == .brew) == (package.kind != nil) else { return nil }
                guard claim(package.id, displayName: package.displayName) else { return nil }
                return InstallPackageSpec(
                    id: package.id,
                    displayName: package.displayName,
                    manager: package.manager,
                    name: package.name,
                    brewKind: package.kind,
                    processNames: package.processNames ?? []
                )
            }

            let resolvedBinaries: [InstallBinarySpec] = (binaries ?? []).compactMap { binary in
                let urls = binary.paths.compactMap { $0.resolve(platform: platform) }
                guard !urls.isEmpty, claim(binary.id, displayName: binary.displayName) else { return nil }
                return InstallBinarySpec(
                    id: binary.id,
                    displayName: binary.displayName,
                    urls: urls,
                    processNames: binary.processNames ?? []
                )
            }

            let resolvedResidues: [InstallResidueSpec] = (residues ?? []).compactMap { residue in
                guard let url = residue.path.resolve(platform: platform),
                      claim(residue.id, displayName: residue.displayName) else {
                    return nil
                }
                return InstallResidueSpec(id: residue.id, displayName: residue.displayName, url: url)
            }

            let resolvedDataRoots: [InstallDataRootSpec] = (dataRoots ?? []).compactMap { root in
                guard root.tier == .userData || root.tier == .credentials else { return nil }
                guard let url = root.path.resolve(platform: platform),
                      claim(root.id, displayName: root.displayName) else {
                    return nil
                }
                return InstallDataRootSpec(id: root.id, displayName: root.displayName, url: url, tier: root.tier)
            }

            return ClientInstallSpec(
                profileID: profileID,
                apps: resolvedApps,
                packages: resolvedPackages,
                binaries: resolvedBinaries,
                residues: resolvedResidues,
                dataRoots: resolvedDataRoots
            )
        }
    }
}
