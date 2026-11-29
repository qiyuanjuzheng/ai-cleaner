/// macOS 内置客户端规则。规则清单由 rules/ 中的 JSON 在构建前生成。
public enum BuiltInClientRules {
    public static let allProfiles: [AIClientProfile] = {
        do {
            return try BuiltInRuleCatalog.load(platform: .macos) { root, relativePath in
                switch root {
                case "home": return relativePath
                case "appSupport": return "Library/Application Support/" + relativePath
                case "caches": return "Library/Caches/" + relativePath
                case "logs": return "Library/Logs/" + relativePath
                default: return nil
                }
            }
        } catch {
            preconditionFailure("Invalid embedded macOS rules: \(error)")
        }
    }()

    /// 按目标平台的 `PlatformAdapter` 解析内置规则包并执行 `SafetyGuard.validateBuiltInContainer` 校验。
    public static func profiles(
        for platform: any PlatformAdapter,
        safetyGuard: SafetyGuard? = nil
    ) -> [AIClientProfile] {
        do {
            let guardToUse = safetyGuard ?? SafetyGuard(platform: platform)
            return try BuiltInRuleCatalog.load(
                platform: BuiltInRuleCatalog.Platform(platform.platform),
                resolving: { root, relativePath in
                    guard let placeholder = PathPlaceholder(rawValue: root),
                          let baseURL = platform.resolve(placeholder) else {
                        return nil
                    }
                    return PlatformPath.normalize(baseURL.appendingPathComponent(relativePath))
                },
                safetyGuard: guardToUse
            )
        } catch {
            CoreLogger.shared.error(
                "内置规则清单解码失败",
                metadata: [
                    "platform": .string(platform.platform.rawValue),
                    "error": .string(String(describing: error))
                ]
            )
            return []
        }
    }

    private static let byID = Dictionary(uniqueKeysWithValues: allProfiles.map { ($0.id, $0) })

    /// 按内置客户端 ID 查找画像；新增客户端无需在此登记静态引用。
    public static func profile(forID id: String) -> AIClientProfile {
        guard let profile = byID[id] else {
            preconditionFailure("Missing embedded macOS profile: \(id)")
        }
        return profile
    }
}
