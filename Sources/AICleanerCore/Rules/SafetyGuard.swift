#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

/// 安全策略判定结果
public enum SafetyDecision: Equatable, Sendable {
    case allowed
    case blocked(reason: String, localized: LocalizedMessage? = nil)

    public var isAllowed: Bool {
        if case .allowed = self { return true }
        return false
    }

    public var blockReason: String? {
        if case let .blocked(reason, _) = self { return reason }
        return nil
    }

    public var localizedReason: LocalizedMessage? {
        if case let .blocked(_, localized) = self { return localized }
        return nil
    }

    static func blocked(_ reason: String, key: String, params: [String: LocalizedParam]? = nil) -> Self {
        .blocked(reason: reason, localized: LocalizedMessage(key: key, params: params))
    }

    func nestedParam(fallback: String) -> LocalizedParam {
        if let localized = localizedReason { return .message(localized) }
        return .string(fallback)
    }
}

/// 路径与内容安全护栏：
/// 1. 阻止系统关键目录、用户主目录及客户端根目录被整体扫描或删除；
/// 2. 明确排除登录态、凭据、API Key、核心配置、用户知识库及主数据库文件；
/// 3. 在扫描与移入废纸篓前双重校验，并拦截指向受保护路径的符号链接。
public struct SafetyGuard: Sendable {
    public let platform: any PlatformAdapter
    public let homeDirectory: URL

    private let platformPolicy: PlatformSafetyPolicy
    private let homePathVariants: Set<String>
    private let lowerHomePathVariants: Set<String>
    private let builtInClientHomeRoots: [String]
    private let clientHomeSubtrees: [String]
    private let cachesPathPrefixes: [String]
    private let lowerCachesPathPrefixes: [String]
    private let rebuildableSystemCachePrefixes: [String]
    private let lowerRebuildableSystemCachePrefixes: [String]
    private let windowsLocalAppDataPrefixes: [String]
    /// 已通过三道闸校验的 skills 根（规范化比较键）。仅 `.skillMount` 档位读取；由 `SidecarServer` 在盘点后注入，
    /// `validateTarget` 不接受调用方传入根路径。空集时 `.skillMount` 对所有链接 fail-closed。
    private let skillMountRoots: Set<String>

    public init(
        platform: any PlatformAdapter = HostPlatformAdapter.shared,
        homeDirectory: URL? = nil,
        skillMountRoots: Set<String> = []
    ) {
        self.platform = platform
        let resolvedInput = (homeDirectory ?? platform.homeDirectory).standardizedFileURL
        self.homeDirectory = resolvedInput
        self.platformPolicy = PlatformSafetyPolicy(platform: platform, home: resolvedInput)
        self.skillMountRoots = skillMountRoots

        self.builtInClientHomeRoots = BuiltInDataProtection.paths(kind: .homeCleanupRoot)
        self.clientHomeSubtrees = BuiltInDataProtection.paths(kind: .homeProtectedSubtree).map { $0.lowercased() }

        let rawHome = PlatformPath.normalize(resolvedInput)
        let resolvedHome = PlatformPath.normalize(platform.resolveSymlinks(at: resolvedInput))
        self.homePathVariants = Set([rawHome, resolvedHome])
        self.lowerHomePathVariants = Set(self.homePathVariants.map { $0.lowercased() })
        self.cachesPathPrefixes = Array(self.homePathVariants).map { "\($0)/Library/Caches/" }
        self.lowerCachesPathPrefixes = Array(self.lowerHomePathVariants).map { "\($0)/library/caches/" }

        // `~/Library/Caches/` stays recognised on every platform (pre-existing behaviour,
        // also used by tests running macOS-style layouts on Linux/Windows hosts).
        var systemCachePrefixes = Set<String>(self.cachesPathPrefixes)
        var localAppDataPrefixes = Set<String>()
        let caseInsensitive = platform.pathsAreCaseInsensitive
        let homeVariants = self.homePathVariants
        func isSafeCacheRoot(_ root: String) -> Bool {
            guard !root.isEmpty, !PlatformPath.isRoot(root) else { return false }
            // Never treat an ancestor of `homeDirectory` (e.g. Windows %LOCALAPPDATA%\Temp
            // when a sandboxed home lives under Temp) as a rebuildable cache root.
            return !homeVariants.contains { home in
                PlatformPath.isEqualOrDescendant(home, of: root, caseInsensitive: caseInsensitive)
            }
        }
        switch platform.platform {
        case .macos:
            break
        case .linux:
            for home in homeVariants {
                systemCachePrefixes.insert("\(home)/.cache/")
            }
            if let xdgCache = platform.resolve(.xdgCache) {
                let raw = PlatformPath.normalize(xdgCache)
                let resolved = PlatformPath.normalize(platform.resolveSymlinks(at: xdgCache))
                for root in [raw, resolved] where isSafeCacheRoot(root) {
                    systemCachePrefixes.insert(root.hasSuffix("/") ? root : "\(root)/")
                }
            }
        case .windows:
            for home in homeVariants {
                localAppDataPrefixes.insert("\(home)/appdata/local/".lowercased())
                systemCachePrefixes.insert("\(home)/AppData/Local/Temp/")
            }
            if let localAppData = platform.resolve(.localAppData) {
                let raw = PlatformPath.normalize(localAppData)
                let resolved = PlatformPath.normalize(platform.resolveSymlinks(at: localAppData))
                for root in [raw, resolved] where isSafeCacheRoot(root) {
                    let prefix = root.hasSuffix("/") ? root : "\(root)/"
                    localAppDataPrefixes.insert(prefix.lowercased())
                    let tempRoot = "\(prefix)Temp"
                    if isSafeCacheRoot(tempRoot) {
                        systemCachePrefixes.insert("\(tempRoot)/")
                    }
                }
            }
        }
        self.rebuildableSystemCachePrefixes = Array(systemCachePrefixes)
        self.lowerRebuildableSystemCachePrefixes = Array(systemCachePrefixes.map { $0.lowercased() })
        self.windowsLocalAppDataPrefixes = Array(localAppDataPrefixes)
    }

    /// 返回替换了 skills 根集合的重建实例。`SafetyGuard` 是不可变值类型，重建而非原地修改。
    public func withSkillMountRoots(_ roots: Set<String>) -> SafetyGuard {
        SafetyGuard(platform: platform, homeDirectory: homeDirectory, skillMountRoots: roots)
    }

    /// 从已校验的盘点源派生 `.skillMount` 合法根集合：只取 `skillsRoot` 且 `allowsCleanup` 的源。
    /// 同时录入原始路径和 `normalizeTempPath` 规范化路径（如 macOS `/tmp` → `/private/tmp`），避免祖先符号链接导致根比对失配。
    public static func skillMountRootKeys(
        from sources: [ResolvedInventorySource],
        platform: any PlatformAdapter
    ) -> Set<String> {
        var keys = Set<String>()
        for source in sources where source.kind == .skillsRoot && source.allowsCleanup {
            keys.insert(PlatformPath.comparisonKey(
                PlatformPath.normalize(source.url),
                caseInsensitive: platform.pathsAreCaseInsensitive
            ))
            keys.insert(PlatformPath.comparisonKey(
                PlatformPath.normalize(Self.normalizeTempPath(source.url, platform: platform)),
                caseInsensitive: platform.pathsAreCaseInsensitive
            ))
        }
        return keys
    }

    /// 校验内置规则在展开子会话或子项时的容器目录本身是否安全（严禁进入系统核心目录或隐私敏感子树，
    /// 同时允许内置规则深入 `~/.claude/projects`、`~/.codex/sessions` 等会话根容器去逐条扫描，
    /// 而这些根容器本身依然被禁止整体删除或添加为整体清理项）。
    public func validateBuiltInContainer(_ url: URL) -> SafetyDecision {
        validateBasePath(url, allowHomeSubdirectoryRoots: true)
    }

    /// 校验社区/本地 ClientPack 插件规则的目标路径：
    /// 1. 必须通过基础 `SafetyGuard` 校验（含通用顶层用户/应用容器拦截）；
    /// 2. 禁止插件规则深入个人文件夹子树（`~/Desktop`、`~/Documents`、`~/Downloads` 等）；
    /// 3. 容器模式禁止直接将内置客户端根目录（如 `~/.claude`）作为扫描根。
    public func validatePluginRuleTarget(
        _ url: URL,
        mode: ScanTargetMode,
        safetyProfile: RuleSafetyProfile
    ) -> SafetyDecision {
        let baseDecision: SafetyDecision
        switch mode {
        case .directory:
            baseDecision = validateTarget(url, safetyProfile: safetyProfile)
        case .children, .projectSessions, .recursiveFiles, .taskWorkspaces:
            baseDecision = validateBuiltInContainer(url)
        }
        guard baseDecision.isAllowed else { return baseDecision }

        let caseInsensitive = platform.pathsAreCaseInsensitive
        let homesToCheck = caseInsensitive ? lowerHomePathVariants : homePathVariants
        for path in pathCandidates(for: url) {
            let comparablePath = caseInsensitive ? path.lowercased() : path
            for home in homesToCheck {
                for personal in Self.blockedPersonalUserSubtrees {
                    let rel = caseInsensitive ? personal.lowercased() : personal
                    let full = "\(home)/\(rel)"
                    if comparablePath == full || comparablePath.hasPrefix(full + "/") {
                        return .blocked(
                            "系统或隐私敏感目录受保护，禁止扫描与清理：~/\(personal)",
                            key: "safety.sensitiveUserDir",
                            params: ["path": .string("~/\(personal)")]
                        )
                    }
                }
                if mode != .directory {
                    for relativeRoot in builtInClientHomeRoots {
                        let rel = caseInsensitive ? relativeRoot.lowercased() : relativeRoot
                        let full = "\(home)/\(rel)"
                        if comparablePath == full {
                            return .blocked(
                                "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/\(relativeRoot)",
                                key: "safety.wholeUserRootBlocked",
                                params: ["path": .string("~/\(relativeRoot)")]
                            )
                        }
                    }
                }
            }
        }
        return .allowed
    }

    /// 校验用户显式添加的「只读代码扫描根目录」是否安全：
    /// 严禁根目录、用户主目录、系统与隐私敏感目录、顶层个人文件夹、云盘同步目录及符号链接；
    /// 允许具体的工作区文件夹（如 `~/workspace`、`~/Documents/code`）或单个 Git 仓库目录。
    public func validateRepoScanRoot(_ url: URL) -> SafetyDecision {
        let pathCheck = validateBasePath(url, allowHomeSubdirectoryRoots: false)
        if !pathCheck.isAllowed {
            return remapRepoScanRootBlock(pathCheck)
        }

        if let identity = try? platform.identity(at: url), identity.kind.isLinkOrReparsePoint {
            if case .reparsePoint = identity.kind {
                return .blocked("跳过指向扫描目录外部的重解析点/目录联接", key: "safety.reparseOutside")
            }
            return .blocked("跳过指向扫描目录外部的符号链接", key: "safety.symlinkOutside")
        }

        let caseInsensitive = platform.pathsAreCaseInsensitive
        let homes = caseInsensitive ? lowerHomePathVariants : homePathVariants
        for candidate in pathCandidates(for: url) {
            let comparable = caseInsensitive ? candidate.lowercased() : candidate
            if platform.platform == .windows && !PlatformPath.hasWindowsDrivePrefix(candidate) {
                return .blocked("系统、同步目录或用户数据受保护：\(candidate)",
                                key: "safety.platform.systemOrSyncProtected",
                                params: ["path": .string(candidate)])
            }
            for home in homes {
                guard comparable.hasPrefix(home + "/") else { continue }
                let relative = String(comparable.dropFirst(home.count + 1)).lowercased()
                let cloudPrefixes = ["library/mobile documents", "onedrive", "dropbox", "google drive"]
                if cloudPrefixes.contains(where: { relative == $0 || relative.hasPrefix($0 + "/") })
                    || relative.hasPrefix("onedrive - ") {
                    return .blocked(
                        "云盘同步目录受保护，禁止作为代码根目录：\(candidate)",
                        key: "safety.repoRoot.cloudSyncProtected",
                        params: ["path": .string(candidate)]
                    )
                }
            }
        }

        return .allowed
    }

    private func remapRepoScanRootBlock(_ decision: SafetyDecision) -> SafetyDecision {
        guard let localized = decision.localizedReason else { return decision }
        let pathParam: String? = {
            if case let .string(value) = localized.params?["path"] { return value }
            return nil
        }()
        switch localized.key {
        case "safety.homeDirBlocked":
            return .blocked(
                "不能将用户主目录作为扫描目录，请选择具体的代码目录",
                key: "safety.repoRoot.homeDir"
            )
        case "safety.systemRootBlocked", "safety.systemProtectedDir":
            let path = pathParam ?? ""
            return .blocked(
                "系统目录不可作为扫描目录：\(path)",
                key: "safety.repoRoot.systemDir",
                params: ["path": .string(path)]
            )
        case "safety.sensitiveUserDir":
            let path = pathParam ?? ""
            return .blocked(
                "系统或隐私配置目录不可作为扫描目录：\(path)",
                key: "safety.repoRoot.sensitiveUserDir",
                params: ["path": .string(path)]
            )
        case "safety.wholeUserRootBlocked":
            let path = pathParam ?? ""
            let stripped = path.hasPrefix("~/") ? String(path.dropFirst(2)) : path
            let isGenericPersonalRoot = Self.uninstallForbiddenUserRoots.contains {
                $0.lowercased() == stripped.lowercased()
            }
            if isGenericPersonalRoot {
                return .blocked(
                    "请勿直接选择整个个人目录（\(path)），请选择其中的代码子目录",
                    key: "safety.repoRoot.topLevelUserDir",
                    params: ["path": .string(path)]
                )
            }
            return .blocked(
                "该目录已由内置客户端规则自动扫描，无需手动添加：\(path)",
                key: "safety.repoRoot.builtInClientDir",
                params: ["path": .string(path)]
            )
        default:
            return decision
        }
    }

    /// 校验单条待展示或待移入废纸篓的目标路径，不遍历目录内容。
    public func validateTarget(
        _ url: URL,
        fileManager: FileManager = .default,
        safetyProfile: RuleSafetyProfile = .standard
    ) -> SafetyDecision {
        validateTarget(url, allowUserOverride: false, safetyProfile: safetyProfile)
    }

    /// 校验单条显式覆盖的目标路径。执行清理时仍须复核目录后代。
    public func validateUserOverrideTarget(_ url: URL, fileManager: FileManager = .default) -> SafetyDecision {
        validateTarget(url, allowUserOverride: true, safetyProfile: .standard)
    }

    /// 规范化临时目录与祖先符号链接路径（保留末级节点符号链接/重解析点身份不穿透）。
    /// `/tmp` → `/private/tmp` 映射仅适用于 macOS；Linux 的 `/tmp` 与 Windows 路径按自身语义解析祖先目录。
    public static func normalizeTempPath(
        _ url: URL,
        platform: (any PlatformAdapter)? = nil
    ) -> URL {
        let platform = platform ?? HostPlatformAdapter.shared
        let standardized = url.standardizedFileURL
        // Windows validates each component before resolving aliases to avoid entering a junction.
        if platform.platform == .windows { return standardized }
        let normalizedPath = PlatformPath.normalize(standardized)

        var workingURL = standardized
        if platform.platform == .macos {
            if normalizedPath == "/tmp" {
                workingURL = URL(fileURLWithPath: "/private/tmp", isDirectory: true)
            } else if normalizedPath.hasPrefix("/tmp/") {
                workingURL = URL(fileURLWithPath: "/private" + normalizedPath).standardizedFileURL
            }
        }

        let resolved = PlatformPath.resolveExistingAncestors(for: workingURL, platform: platform)
        if platform.platform == .macos {
            // System Foundation may collapse /private/tmp to /tmp for the directory itself.
            let path = PlatformPath.fileSystemPath(for: resolved)
            if path == "/tmp" || path.hasPrefix("/tmp/") {
                return URL(fileURLWithPath: "/private" + path, isDirectory: resolved.hasDirectoryPath)
            }
        }
        return resolved
    }

    private func validateTarget(
        _ url: URL,
        allowUserOverride: Bool,
        safetyProfile: RuleSafetyProfile = .standard
    ) -> SafetyDecision {
        let pathCheck = validateBasePath(url, allowHomeSubdirectoryRoots: false)
        guard pathCheck.isAllowed else { return pathCheck }

        if safetyProfile == .skillMount {
            return validateSkillMountTarget(url, allowUserOverride: allowUserOverride)
        }
        if safetyProfile == .skillCopy {
            return validateSkillCopyTarget(url)
        }

        let identity: FileIdentity?
        switch inspectIdentityForSafety(at: url) {
        case .found(let info):
            identity = info
            let inspection = validateNode(at: url, identity: info)
            guard inspection.isAllowed else { return inspection }
        case .missing:
            identity = nil
        case .blocked(let decision):
            return decision
        }

        let isLinkOrReparse = identity?.kind.isLinkOrReparsePoint ?? false
        if isLinkOrReparse {
            let resolved = platform.resolveSymlinks(at: url)
            let parentPath = PlatformPath.normalize(
                platform.resolveSymlinks(at: url.deletingLastPathComponent())
            )
            let resolvedPath = PlatformPath.normalize(resolved)
            guard PlatformPath.isEqualOrDescendant(
                resolvedPath,
                of: parentPath,
                caseInsensitive: platform.pathsAreCaseInsensitive
            ) else {
                if case .reparsePoint = identity?.kind {
                    return .blocked("跳过指向扫描目录外部的重解析点/目录联接", key: "safety.reparseOutside")
                }
                return .blocked("跳过指向扫描目录外部的符号链接", key: "safety.symlinkOutside")
            }

            if let resolvedIdentity = try? platform.identity(at: resolved) {
                let resolvedSpecialCheck = Self.validateSpecialNode(identity: resolvedIdentity, url: resolved)
                guard resolvedSpecialCheck.isAllowed else { return resolvedSpecialCheck }

                if !allowUserOverride && (safetyProfile == .standard || safetyProfile == .devCache) {
                    let check = validateEntry(url: resolved, isDirectory: resolvedIdentity.kind == .directory)
                    if let reason = check.blockReason {
                        return .blocked(
                            "符号链接指向受保护条目：\(reason)",
                            key: "safety.symlinkToProtected",
                            params: ["reason": check.nestedParam(fallback: reason)]
                        )
                    }
                }
            }
        }

        let isDirectory = identity?.kind == .directory
        return (allowUserOverride || safetyProfile == .ephemeralWorkspace)
            ? .allowed
            : validateSoftProtection(url: url, isDirectory: isDirectory)
    }

    /// `.skillMount` 档位：只放行「已校验 skills 根的直接子项」且「目标不存在」的符号链接本身。其余一律按原规则。
    private func validateSkillMountTarget(_ url: URL, allowUserOverride: Bool) -> SafetyDecision {
        // 1. Windows 不放宽重解析点保护。
        if platform.platform == .windows {
            if let identity = try? platform.identity(at: url), identity.kind.isLinkOrReparsePoint {
                return .blocked("Windows 符号链接或重解析点受保护", key: "safety.windows.reparseProtected")
            }
            return validateTarget(url, allowUserOverride: allowUserOverride, safetyProfile: .standard)
        }

        // 2. 链接父目录必须在已校验的根集合内。
        let parentURL = url.deletingLastPathComponent()
        let rawParentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(parentURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let normParentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(Self.normalizeTempPath(parentURL, platform: platform)),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        guard skillMountRoots.contains(rawParentKey) || skillMountRoots.contains(normParentKey) else {
            return .blocked("符号链接不在已校验的 skills 根内", key: "safety.skillMount.outsideRoot")
        }

        guard let identity = try? platform.identity(at: url), identity.kind == .symlink else {
            // 不是符号链接：`.skillMount` 对真实目录不生效，走原规则。
            return validateTarget(url, allowUserOverride: allowUserOverride, safetyProfile: .standard)
        }

        // 3. 只放行悬空链接（readlink 目标显式返回 notFound，不把 accessDenied/ioError 误判为悬空）。
        guard let rawTarget = platform.readLink(at: url), !rawTarget.isEmpty else {
            return .blocked("无法读取符号链接目标", key: "safety.skillMount.notDangling")
        }
        let resolvedTarget = Self.resolveSingleHopLinkTarget(rawTarget: rawTarget, linkURL: url)
        do {
            _ = try platform.identity(at: resolvedTarget)
            return .blocked("符号链接目标仍然存在，不是悬空链接", key: "safety.skillMount.notDangling")
        } catch PlatformFileError.notFound {
            // genuinely dangling
        } catch {
            return .blocked("无法验证符号链接目标状态", key: "safety.skillMount.notDangling")
        }

        // 4. 目标路径仍过硬保护（凭据目录、socket 等）。
        let hardCheck = validateHardProtection(path: PlatformPath.normalize(resolvedTarget))
        if !hardCheck.isAllowed { return hardCheck }

        return .allowed
    }

    /// 解析单跳相对/绝对链接目标（不递归展开），与 `SkillInventoryScanner.resolveSingleHopTarget` 语义一致。
    static func resolveSingleHopLinkTarget(rawTarget: String, linkURL: URL) -> URL {
        let normalizedTarget: String
        if PlatformPath.isAbsolute(rawTarget) {
            normalizedTarget = PlatformPath.normalize(rawTarget)
        } else {
            let parentNorm = PlatformPath.normalize(linkURL.deletingLastPathComponent())
            let joined = parentNorm.hasSuffix("/") ? "\(parentNorm)\(rawTarget)" : "\(parentNorm)/\(rawTarget)"
            normalizedTarget = PlatformPath.normalize(joined)
        }
        return URL(fileURLWithPath: normalizedTarget).standardizedFileURL
    }

    /// `.skillCopy` 档位：只放行位于已校验 `skillMountRoots` 内的直接真实目录（绝不放行链接/重解析点）。
    /// 保留全部硬保护与节点检查，仅跳过面向缓存扫描的软保护文件名。
    private func validateSkillCopyTarget(_ url: URL) -> SafetyDecision {
        let parentURL = url.deletingLastPathComponent()
        let parentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(parentURL),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        let normalizedParentKey = PlatformPath.comparisonKey(
            PlatformPath.normalize(SafetyGuard.normalizeTempPath(parentURL, platform: platform)),
            caseInsensitive: platform.pathsAreCaseInsensitive
        )
        guard skillMountRoots.contains(parentKey) || skillMountRoots.contains(normalizedParentKey) else {
            return .blocked("目录不在已校验的 skills 根内", key: "safety.skillCopy.outsideRoot")
        }
        guard let identity = try? platform.identity(at: url) else {
            return .blocked("无法验证技能目录状态", key: "safety.skillCopy.notDirectory")
        }
        if identity.kind.isLinkOrReparsePoint {
            if platform.platform == .windows {
                return .blocked("Windows 符号链接或重解析点受保护", key: "safety.windows.reparseProtected")
            }
            return .blocked("不允许将符号链接作为技能目录副本清理", key: "safety.skillCopy.symlinkBlocked")
        }
        let inspection = validateNode(at: url, identity: identity, safetyProfile: .skillCopy)
        guard inspection.isAllowed else { return inspection }
        guard identity.kind == .directory else {
            return .blocked("仅允许清理真实技能目录副本", key: "safety.skillCopy.notDirectory")
        }
        return validateHardProtection(path: PlatformPath.normalize(url))
    }

    /// 校验单个文件或子目录是否命中硬保护或受保护数据库文件（供 `.skillCopy` 预检与后代校验使用）
    public func validateSkillCopyEntry(url: URL, isDirectory: Bool) -> SafetyDecision {
        let hardCheck = validateHardProtection(path: PlatformPath.normalize(url))
        guard hardCheck.isAllowed else { return hardCheck }
        if !isDirectory {
            let fileName = PlatformPath.lastPathComponent(PlatformPath.normalize(url))
            let lowerName = fileName.lowercased()
            let ext = PlatformPath.pathExtension(Self.databaseBaseName(lowerName))
            if Self.protectedDatabaseExtensions.contains(ext) {
                return .blocked("受保护的数据库文件：\(fileName)", key: "safety.protectedDatabaseFile", params: ["name": .string(fileName)])
            }
        }
        return .allowed
    }

    /// 校验单个文件或子目录的名称与扩展名是否属于受保护资产
    public func validateEntry(url: URL, isDirectory: Bool) -> SafetyDecision {
        let hardCheck = validateHardProtection(path: PlatformPath.normalize(url))
        guard hardCheck.isAllowed else { return hardCheck }
        return validateSoftProtection(url: url, isDirectory: isDirectory)
    }

    func validateDescendant(
        at url: URL,
        identity: FileIdentity,
        allowUserOverride: Bool = false,
        safetyProfile: RuleSafetyProfile = .standard,
        worktreeRoot: URL? = nil
    ) -> SafetyDecision {
        if safetyProfile == .repoWorktree, url.lastPathComponent.lowercased() == ".git" {
            if identity.kind == .regular, let worktreeRoot,
               PlatformPath.normalize(url.deletingLastPathComponent()) == PlatformPath.normalize(worktreeRoot) {
                return validateNode(at: url, identity: identity, safetyProfile: safetyProfile)
            }
            if let worktreeRoot, isInsideRebuildableDependencyCache(url, relativeTo: worktreeRoot) {
                return validateNode(at: url, identity: identity, safetyProfile: safetyProfile)
            }
            return .blocked("此工作树包含嵌套的 Git 仓库。为保护仓库内容，已阻止清理。", key: "safety.worktree.nestedRepository")
        }
        let inspection = validateNode(at: url, identity: identity, safetyProfile: safetyProfile)
        guard inspection.isAllowed else { return inspection }
        if safetyProfile == .skillCopy {
            return validateSkillCopyEntry(url: url, isDirectory: identity.kind == .directory)
        }
        if allowUserOverride {
            return validateHardProtection(path: PlatformPath.normalize(url))
        }
        if safetyProfile == .repoWorktree {
            let inBuildArtifact = worktreeRoot.map {
                isInsideRebuildableBuildArtifact(url, relativeTo: $0)
            } ?? false
            return validateHardProtection(
                path: PlatformPath.normalize(url),
                allowClientDataOverride: inBuildArtifact
            )
        }
        if safetyProfile == .ephemeralWorkspace || safetyProfile == .devCache {
            return validateHardProtection(path: PlatformPath.normalize(url), allowClientDataOverride: true)
        }
        return validateEntry(url: url, isDirectory: identity.kind == .directory)
    }

    private func validateNode(
        at url: URL,
        identity: FileIdentity,
        safetyProfile: RuleSafetyProfile = .standard
    ) -> SafetyDecision {
        if platform.platform == .windows {
            if identity.kind.isLinkOrReparsePoint {
                return .blocked("Windows 符号链接或重解析点受保护", key: "safety.windows.reparseProtected")
            }
            // Git for Windows 默认对 linked worktree 的 `.git` 指针文件设置 FILE_ATTRIBUTE_HIDDEN（core.hideDotFiles=dotGitOnly）。
            // 工作树安全档位仅放行常规 `.git` 指针文件的隐藏属性。
            let isAllowedWindowsWorktreeGitPointer =
                (safetyProfile == .ephemeralWorkspace || safetyProfile == .repoWorktree)
                && identity.kind == .regular
                && PlatformPath.lastPathComponent(PlatformPath.normalize(url)).lowercased() == ".git"
            if identity.isHiddenOrSystem && !isAllowedWindowsWorktreeGitPointer {
                return .blocked("Windows 隐藏或系统条目受保护", key: "safety.windows.hiddenOrSystem")
            }
            if identity.kind == .regular, platform.hasActiveFileLock(at: url) {
                return .blocked("文件正被 Windows 进程占用，请关闭相关应用后重新扫描", key: "safety.windows.fileLocked")
            }
        }
        return Self.validateSpecialNode(identity: identity, url: url)
    }

    private func validateSoftProtection(url: URL, isDirectory: Bool) -> SafetyDecision {
        let fileName = PlatformPath.lastPathComponent(PlatformPath.normalize(url))
        let lowerName = fileName.lowercased()

        if lowerName.isEmpty || lowerName == "." || lowerName == ".." {
            return .blocked("无效的文件名", key: "safety.invalidFileName")
        }

        if isDirectory {
            if lowerName == ".git" {
                return .blocked("受保护的应用状态或敏感目录：\(fileName)", key: "safety.protectedAppStateDir", params: ["name": .string(fileName)])
            }
            if Self.userDataProtectedDirectoryNames.contains(lowerName) && !isInsideRebuildableSystemCacheDirectory(url: url) {
                return .blocked("受保护的应用状态/用户数据目录：\(fileName)", key: "safety.protectedUserDataDir", params: ["name": .string(fileName)])
            }
        } else {
            if Self.protectedFileNames.contains(lowerName) || Self.protectedClientConfigNames.contains(lowerName) {
                return .blocked("受保护的核心配置文件：\(fileName)", key: "safety.protectedConfigFile", params: ["name": .string(fileName)])
            }

            if Self.protectedFilePrefixes.contains(where: { lowerName.hasPrefix($0) }) {
                return .blocked("受保护的核心配置文件：\(fileName)", key: "safety.protectedConfigFile", params: ["name": .string(fileName)])
            }

            let ext = PlatformPath.pathExtension(Self.databaseBaseName(lowerName))
            if Self.protectedDatabaseExtensions.contains(ext) {
                // 仅允许 macOS ~/Library/Caches/ 下由 URLCache 生成的临时 Cache.db* 文件
                if isMacOSURLCacheFile(url: url, lowerFileName: lowerName) {
                    return .allowed
                }
                return .blocked("受保护的数据库文件：\(fileName)", key: "safety.protectedDatabaseFile", params: ["name": .string(fileName)])
            }
        }

        return .allowed
    }

    /// 清理前复核目标与目录后代。显式覆盖只跳过可覆盖的名称与扩展名规则。
    /// 使用 `PlatformAdapter` 逐层显式遍历，绝不穿透符号链接或 Windows 重解析点/目录联接。
    public func validateTargetRecursively(
        _ url: URL,
        fileManager: FileManager = .default,
        allowUserOverride: Bool = false,
        safetyProfile: RuleSafetyProfile = .standard,
        isCancelled: @Sendable () -> Bool = { false },
        tempLockPolicy: TempLockPolicy? = nil
    ) -> SafetyDecision {
        validateTargetRecursively(
            url, allowUserOverride: allowUserOverride, safetyProfile: safetyProfile,
            isCancelled: isCancelled, tempLockPolicy: tempLockPolicy, observeEntry: nil
        )
    }

    func validateTargetRecursively(
        _ url: URL,
        allowUserOverride: Bool,
        safetyProfile: RuleSafetyProfile,
        isCancelled: @Sendable () -> Bool = { false },
        tempLockPolicy: TempLockPolicy?,
        observeEntry: ((FileIdentity, Bool) -> Void)?
    ) -> SafetyDecision {
        if isCancelled() {
            return .blocked("操作已取消，未完成安全检查", key: "safety.cancelled")
        }
        let baseDecision = validateTarget(url, allowUserOverride: allowUserOverride, safetyProfile: safetyProfile)
        guard baseDecision.isAllowed else { return baseDecision }
        let rootIdentity: FileIdentity
        switch inspectIdentityForSafety(at: url) {
        case .found(let info):
            rootIdentity = info
        case .missing:
            return .allowed
        case .blocked(let decision):
            return decision
        }
        observeEntry?(rootIdentity, true)

        let lockCutoff = tempLockPolicy.map { Date().addingTimeInterval(-Double($0.cooldownHours) * 3600) }
        func isActiveTempLock(_ candidate: URL, identity: FileIdentity) -> Bool {
            guard let tempLockPolicy, let lockCutoff else { return false }
            return tempLockPolicy.isActive(at: candidate, identity: identity, cutoff: lockCutoff, platform: platform)
        }
        let activeLock = SafetyDecision.blocked(
            "临时条目正在被进程使用（检测到活跃锁文件），请等待任务结束后再清理",
            key: "safety.workspace.activeTaskLock"
        )
        if isActiveTempLock(url, identity: rootIdentity) { return activeLock }

        guard rootIdentity.kind == .directory else {
            return .allowed
        }

        var directoryStack: [URL] = [url]
        while let currentDir = directoryStack.popLast() {
            if isCancelled() {
                return .blocked("操作已取消，未完成安全检查", key: "safety.cancelled")
            }
            guard let children = try? platform.contentsOfDirectory(at: currentDir) else {
                return .blocked("无法检查目录内容", key: "safety.cannotInspectDir")
            }

            for childURL in children {
                if isCancelled() {
                    return .blocked("操作已取消，未完成安全检查", key: "safety.cancelled")
                }
                guard let childIdentity = try? platform.identity(at: childURL) else {
                    return .blocked(
                        "无法检查目录内的条目：\(childURL.lastPathComponent)",
                        key: "safety.cannotInspectDirEntry",
                        params: ["name": .string(childURL.lastPathComponent)]
                    )
                }

                if isActiveTempLock(childURL, identity: childIdentity) { return activeLock }
                observeEntry?(childIdentity, false)

                let decision = validateRecursiveDescendant(
                    childURL, identity: childIdentity, rootURL: url, rootIdentity: rootIdentity,
                    allowUserOverride: allowUserOverride, safetyProfile: safetyProfile
                )
                guard decision.isAllowed else { return decision }
                if childIdentity.kind == .directory {
                    directoryStack.append(childURL)
                }
            }
        }

        return .allowed
    }

    func isNestedMount(_ identity: FileIdentity, in root: FileIdentity, safetyProfile: RuleSafetyProfile) -> Bool {
        identity.kind == .directory && identity.volumeID != root.volumeID
    }

    private enum IdentityInspection {
        case found(FileIdentity)
        case missing
        case blocked(SafetyDecision)
    }

    private func inspectIdentityForSafety(at url: URL) -> IdentityInspection {
        do {
            return .found(try platform.identity(at: url))
        } catch let error as PlatformFileError {
            if case .notFound = error {
                return .missing
            }
            return .blocked(.blocked(
                "无法检查条目权限或文件信息：\(url.lastPathComponent)",
                key: "safety.cannotInspectDirEntry",
                params: ["name": .string(url.lastPathComponent)]
            ))
        } catch {
            return .blocked(.blocked(
                "无法检查条目权限或文件信息：\(url.lastPathComponent)",
                key: "safety.cannotInspectDirEntry",
                params: ["name": .string(url.lastPathComponent)]
            ))
        }
    }

    /// Shared by scan-time inspection and live cleanup using the identity from the current walk.
    func validateRecursiveDescendant(
        _ childURL: URL,
        identity childIdentity: FileIdentity,
        rootURL: URL,
        rootIdentity: FileIdentity,
        allowUserOverride: Bool,
        safetyProfile: RuleSafetyProfile
    ) -> SafetyDecision {
        let descendantCheck = validateDescendant(at: childURL, identity: childIdentity,
                                                 allowUserOverride: allowUserOverride,
                                                 safetyProfile: safetyProfile, worktreeRoot: rootURL)
        if let reason = descendantCheck.blockReason {
            return .blocked(
                "目录内包含受保护内容：\(reason)",
                key: "safety.dirContainsProtected",
                params: ["reason": descendantCheck.nestedParam(fallback: reason)]
            )
        }

        if childIdentity.kind.isLinkOrReparsePoint && safetyProfile != .repoWorktree {
            let resolved = platform.resolveSymlinks(at: childURL)
            let resolvedNormalized = PlatformPath.normalize(resolved)
            let hardLinkCheck = validateHardProtection(
                path: resolvedNormalized,
                allowClientDataOverride: !allowUserOverride && (safetyProfile == .ephemeralWorkspace || safetyProfile == .devCache)
            )
            if let reason = hardLinkCheck.blockReason {
                return .blocked(
                    "目录内的符号链接指向受保护内容：\(reason)",
                    key: "safety.dirSymlinkToProtected",
                    params: ["reason": hardLinkCheck.nestedParam(fallback: reason)]
                )
            }
            if let resolvedIdentity = try? platform.identity(at: resolved) {
                let specialCheck = Self.validateSpecialNode(identity: resolvedIdentity, url: resolved)
                if let reason = specialCheck.blockReason {
                    return .blocked(
                        "目录内的符号链接指向特殊系统节点：\(reason)",
                        key: "safety.dirSymlinkToSpecial",
                        params: ["reason": specialCheck.nestedParam(fallback: reason)]
                    )
                }
            }
        }

        if isNestedMount(childIdentity, in: rootIdentity, safetyProfile: safetyProfile) {
            return .blocked(
                "目录内包含其他挂载卷：\(childURL.lastPathComponent)",
                key: "safety.dirContainsMount",
                params: ["name": .string(childURL.lastPathComponent)]
            )
        }
        return .allowed
    }

    // MARK: - Private Helpers

    private func validateHardProtection(
        path: String,
        allowContainerRoots: Bool = false,
        allowClientDataOverride: Bool = false,
        allowUninstallClientRoots: Bool = false
    ) -> SafetyDecision {
        let normalizedPath = PlatformPath.normalize(path)
        if let detail = platformPolicy.violationDetail(
            for: normalizedPath,
            allowContainerRoots: allowContainerRoots,
            allowClientDataOverride: allowClientDataOverride,
            allowUninstallClientRoots: allowUninstallClientRoots
        ) {
            return .blocked(reason: detail.reason, localized: detail.localized)
        }
        let lowerPath = normalizedPath.lowercased()
        let components = lowerPath.split(separator: "/")
        let fileName = PlatformPath.lastPathComponent(normalizedPath)
        let baseName = Self.databaseBaseName(fileName.lowercased())

        // 系统级凭据目录与 Socket 文件始终禁止清理，不受风险覆盖影响
        if let component = components.first(where: { Self.systemProtectedStorageNames.contains(String($0)) }) {
            return .blocked("已锁定系统凭据目录：\(component)", key: "safety.lockedSystemCredDir", params: ["name": .string(String(component))])
        }
        if fileName.lowercased().hasSuffix(".sock") {
            return .blocked("Unix Domain Socket 文件不允许清理：\(fileName)", key: "safety.unixSocket", params: ["name": .string(fileName)])
        }

        // 普通清理及其风险确认均保留客户端登录态、主库与凭据保护。
        // 只有专用校验档位和白名单卸载可以放宽这组检查。
        if !allowClientDataOverride {
            if let component = components.first(where: { Self.hardProtectedStorageNames.contains(String($0)) }) {
                return .blocked("已锁定登录态或客户端数据：\(component)", key: "safety.lockedLoginOrData", params: ["name": .string(String(component))])
            }
            if let subtree = clientHomeSubtrees.first(where: { subtree in
                lowerHomePathVariants.contains { home in
                    let root = "\(home)/\(subtree)"
                    return lowerPath == root || lowerPath.hasPrefix(root + "/")
                }
            }) {
                return .blocked("已锁定凭据或客户端存储：~/\(subtree)", key: "safety.lockedCredOrStorage", params: ["path": .string("~/\(subtree)")])
            }
            let isCodexStateDatabase = components.contains(".codex")
                && Self.isCodexStateDatabaseName(baseName)
            if Self.mainDatabaseNames.contains(baseName) || Self.protectedClientDatabaseNames.contains(baseName)
                || isCodexStateDatabase {
                return .blocked("已锁定客户端主数据库及附属文件：\(fileName)", key: "safety.lockedMainDatabase", params: ["name": .string(fileName)])
            }
            let fuzzyCredentialHit = !Self.isNonCredentialStaticAsset(baseName)
                && Self.credentialKeywords.contains(where: { baseName.contains($0) })
            if Self.credentialFileNames.contains(baseName)
                || Self.credentialFilePrefixes.contains(where: { baseName.hasPrefix($0) })
                || fuzzyCredentialHit
                || Self.credentialExtensions.contains(PlatformPath.pathExtension(baseName)) {
                return .blocked("已锁定登录凭据或密钥：\(fileName)", key: "safety.lockedCredentialFile", params: ["name": .string(fileName)])
            }
        }

        return .allowed
    }

    private static func validateSpecialNode(identity: FileIdentity, url: URL) -> SafetyDecision {
        if identity.kind.isSpecialNode {
            let name = PlatformPath.lastPathComponent(PlatformPath.normalize(url))
            return .blocked("特殊系统节点（Socket/FIFO/设备文件）不允许清理：\(name)", key: "safety.specialSystemNode", params: ["name": .string(name)])
        }
        return .allowed
    }

    /// 返回 `url` 父目录相对于 `root` 的小写路径段；若不在 `root` 之内则返回空数组。
    private func relativeParentSegments(of url: URL, relativeTo root: URL) -> [String] {
        let caseInsensitive = platform.pathsAreCaseInsensitive
        let normalizedRoot = PlatformPath.comparisonKey(PlatformPath.normalize(root), caseInsensitive: caseInsensitive)
        let normalizedParent = PlatformPath.comparisonKey(
            PlatformPath.normalize(url.deletingLastPathComponent()),
            caseInsensitive: caseInsensitive
        )
        let prefix = normalizedRoot.hasSuffix("/") ? normalizedRoot : normalizedRoot + "/"
        guard normalizedParent.hasPrefix(prefix) else { return [] }
        let relative = normalizedParent.dropFirst(prefix.count)
        return relative.split(separator: "/").map { $0.lowercased() }
    }

    /// 识别位于常见可重建依赖缓存目录内的 `.git`（例如 SwiftPM `.build/checkouts/<pkg>/.git`、
    /// `node_modules/.../.git`、`target/.../.git`），避免把构建产物中的依赖检出误判为用户嵌套仓库或子模块。
    private func isInsideRebuildableDependencyCache(_ url: URL, relativeTo root: URL) -> Bool {
        let segments = relativeParentSegments(of: url, relativeTo: root)
        guard !segments.isEmpty else { return false }
        for index in segments.indices {
            let segment = segments[index]
            if Self.rebuildableDependencyCacheAncestors.contains(segment) {
                return true
            }
            if segment == ".build", index + 1 < segments.count,
               segments[index + 1] == "checkouts" || segments[index + 1] == "repositories" {
                return true
            }
            if segment == ".yarn", index + 1 < segments.count,
               segments[index + 1] == "cache" || segments[index + 1] == "unplugged" {
                return true
            }
            if segment == "target", index + 1 < segments.count {
                return true
            }
        }
        return false
    }

    /// 识别位于可重建构建产物或第三方依赖目录内的后代条目（如 `.build/`、`node_modules/`、`target/`、`dist/` 等）。
    /// 在 `.repoWorktree` 档位下，这些目录内的编译索引、依赖源码与打包产物不参与凭据关键词/客户端存储名等启发式拦截，
    /// 但仍保持系统凭据目录（`.ssh`/`.gnupg`/`keychains`）、`.sock`、特殊系统节点、跨挂载卷与平台硬护栏检查。
    private func isInsideRebuildableBuildArtifact(_ url: URL, relativeTo root: URL) -> Bool {
        let segments = relativeParentSegments(of: url, relativeTo: root)
        guard !segments.isEmpty else { return false }
        for index in segments.indices {
            let segment = segments[index]
            if Self.rebuildableBuildArtifactAncestors.contains(segment) || segment.hasPrefix("cmake-build-") {
                return true
            }
            if segment == ".yarn", index + 1 < segments.count,
               segments[index + 1] == "cache" || segments[index + 1] == "unplugged" {
                return true
            }
        }
        return false
    }

    private static func databaseBaseName(_ name: String) -> String {
        guard let suffix = databaseSidecarSuffixes.first(where: { name.hasSuffix($0) }) else { return name }
        return String(name.dropLast(suffix.count))
    }

    private func validateBasePath(
        _ url: URL,
        allowHomeSubdirectoryRoots: Bool
    ) -> SafetyDecision {
        guard url.isFileURL else {
            return .blocked("仅支持本地文件路径", key: "safety.localFileOnly")
        }

        let raw = PlatformPath.normalize(url)
        if let detail = platformPolicy.violationDetail(
            for: raw,
            allowContainerRoots: allowHomeSubdirectoryRoots
        ) {
            return .blocked(reason: detail.reason, localized: detail.localized)
        }
        if platform.platform == .windows, let detail = windowsReparseBoundary(for: url) {
            return .blocked(reason: detail.reason, localized: detail.localized)
        }
        let candidates = pathCandidates(for: url)
        let caseInsensitive = platform.pathsAreCaseInsensitive
        for path in candidates {
            let hardCheck = validateHardProtection(
                path: path,
                allowContainerRoots: allowHomeSubdirectoryRoots
            )
            guard hardCheck.isAllowed else { return hardCheck }

            let systemCheck = Self.validateSystemPath(path, caseInsensitive: caseInsensitive)
            guard systemCheck.isAllowed else { return systemCheck }

            if caseInsensitive {
                if lowerHomePathVariants.contains(path.lowercased()) {
                    return .blocked("用户主目录不允许作为清理目标", key: "safety.homeDirBlocked")
                }
            } else if homePathVariants.contains(path) {
                return .blocked("用户主目录不允许作为清理目标", key: "safety.homeDirBlocked")
            }

            let homesToCheck = caseInsensitive ? lowerHomePathVariants : homePathVariants
            let comparablePath = caseInsensitive ? path.lowercased() : path

            for home in homesToCheck {
                for relativeSensitive in Self.blockedSensitiveUserSubtrees {
                    let rel = caseInsensitive ? relativeSensitive.lowercased() : relativeSensitive
                    let full = "\(home)/\(rel)"
                    if comparablePath == full || comparablePath.hasPrefix(full + "/") {
                        return .blocked(
                            "系统或隐私敏感目录受保护，禁止扫描与清理：~/\(relativeSensitive)",
                            key: "safety.sensitiveUserDir",
                            params: ["path": .string("~/\(relativeSensitive)")]
                        )
                    }
                }

                for relativeRoot in Self.blockedExactUserRoots {
                    let rel = caseInsensitive ? relativeRoot.lowercased() : relativeRoot
                    let full = "\(home)/\(rel)"
                    if comparablePath == full {
                        return .blocked(
                            "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/\(relativeRoot)",
                            key: "safety.wholeUserRootBlocked",
                            params: ["path": .string("~/\(relativeRoot)")]
                        )
                    }
                }

                if !allowHomeSubdirectoryRoots {
                    for relativeRoot in builtInClientHomeRoots {
                        let rel = caseInsensitive ? relativeRoot.lowercased() : relativeRoot
                        let full = "\(home)/\(rel)"
                        if comparablePath == full {
                            return .blocked(
                                "不能直接清理整个目录，请仅选择其缓存或日志子目录：~/\(relativeRoot)",
                                key: "safety.wholeUserRootBlocked",
                                params: ["path": .string("~/\(relativeRoot)")]
                            )
                        }
                    }
                }
            }
        }

        return .allowed
    }

    private func windowsReparseBoundary(for url: URL) -> (reason: String, localized: LocalizedMessage)? {
        var path = PlatformPath.normalize(url)
        var components: [URL] = []
        #if !os(Windows)
        // When simulating Windows on a POSIX host (e.g., macOS /var -> /private/var),
        // stop ascending once we reach the sandbox home boundary so host OS symlinks
        // above the test sandbox do not falsely reject every simulated Windows path.
        let lowerPath = path.lowercased()
        let stopAtHome = lowerHomePathVariants.first { home in
            lowerPath == home || lowerPath.hasPrefix(home + "/")
        }
        #endif
        while !PlatformPath.isRoot(path) {
            components.append(URL(fileURLWithPath: path))
            #if !os(Windows)
            if let stopAtHome, path.lowercased() == stopAtHome {
                break
            }
            #endif
            guard let parent = PlatformPath.parent(of: path), parent != path else { break }
            path = parent
        }
        for component in components.reversed() {
            do {
                if try platform.identity(at: component).kind.isLinkOrReparsePoint {
                    return (
                        "路径包含受保护的 Windows 符号链接或重解析点：\(component.lastPathComponent)",
                        LocalizedMessage(key: "safety.windows.pathContainsReparse", params: ["name": .string(component.lastPathComponent)])
                    )
                }
            } catch PlatformFileError.notFound {
                break  // Missing rule paths on an uninstalled client are normal.
            } catch {
                return (
                    "无法确认 Windows 路径安全：\(component.lastPathComponent)",
                    LocalizedMessage(key: "safety.windows.cannotVerifyPath", params: ["name": .string(component.lastPathComponent)])
                )
            }
        }
        return nil
    }

    private func pathCandidates(for url: URL) -> [String] {
        let raw = PlatformPath.normalize(url)
        let resolved = PlatformPath.normalize(platform.resolveSymlinks(at: url))
        if raw == resolved {
            return [raw]
        }
        return [raw, resolved]
    }

    private func isInsideRebuildableSystemCacheDirectory(url: URL) -> Bool {
        let candidates = pathCandidates(for: url)
        if platform.pathsAreCaseInsensitive {
            let prefixMatched = candidates.contains { candidate in
                let lower = candidate.lowercased()
                return lowerRebuildableSystemCachePrefixes.contains { lower.hasPrefix($0) }
            }
            if prefixMatched { return true }
            if platform.platform == .windows {
                return candidates.contains { candidate in
                    let lower = candidate.lowercased()
                    for prefix in windowsLocalAppDataPrefixes where lower.hasPrefix(prefix) {
                        let relative = String(lower.dropFirst(prefix.count))
                        let segments = relative.split(separator: "/")
                        // 仅当位于 %LOCALAPPDATA%/<app>/.../cache(s)/... 子目录内时视作可重建缓存
                        if segments.count >= 3,
                           segments.dropFirst().dropLast().contains(where: { $0 == "cache" || $0 == "caches" }) {
                            return true
                        }
                    }
                    return false
                }
            }
            return false
        }
        return candidates.contains { candidate in
            rebuildableSystemCachePrefixes.contains { candidate.hasPrefix($0) }
        }
    }

    private func isMacOSURLCacheFile(url: URL, lowerFileName: String) -> Bool {
        guard Self.databaseBaseName(lowerFileName) == "cache.db" else {
            return false
        }
        let resolvedPath = PlatformPath.normalize(platform.resolveSymlinks(at: url))
        if platform.pathsAreCaseInsensitive {
            let lower = resolvedPath.lowercased()
            return lowerCachesPathPrefixes.contains { lower.hasPrefix($0) }
        }
        return cachesPathPrefixes.contains { resolvedPath.hasPrefix($0) }
    }

    private static func validateSystemPath(_ path: String, caseInsensitive: Bool) -> SafetyDecision {
        let comparablePath = caseInsensitive ? path.lowercased() : path
        let exactSet = caseInsensitive ? lowerBlockedExactSystemPaths : blockedExactSystemPaths
        if path.isEmpty || PlatformPath.isRoot(path) || exactSet.contains(comparablePath) {
            return .blocked("系统根目录或核心路径不允许操作：\(path)", key: "safety.systemRootBlocked", params: ["path": .string(path)])
        }

        let protectedRoots = caseInsensitive ? lowerBlockedSystemRoots : blockedSystemRoots
        for root in protectedRoots where comparablePath == root || comparablePath.hasPrefix(root + "/") {
            return .blocked("系统受保护目录不允许操作：\(path)", key: "safety.systemProtectedDir", params: ["path": .string(path)])
        }

        return .allowed
    }

    // MARK: - Policy Constants

    private static let blockedExactSystemPaths: Set<String> = [
        "/",
        "/System",
        "/Library",
        "/Applications",
        "/Users",
        "/Volumes",
        "/bin",
        "/sbin",
        "/usr",
        "/etc",
        "/private",
        "/private/etc",
        "/private/var",
        "/var",
        "/dev",
        "/cores",
        "/opt",
        "/tmp",
        "/private/tmp",
        "/var/folders",
        "/private/var/folders"
    ]

    private static let lowerBlockedExactSystemPaths: Set<String> = Set(
        blockedExactSystemPaths.map { $0.lowercased() }
    )

    private static let blockedSystemRoots: [String] = [
        "/System",
        "/usr",
        "/bin",
        "/sbin",
        "/etc",
        "/private/etc",
        "/dev",
        "/cores",
        "/Library/Keychains",
        "/Library/Preferences",
        "/private/var/db",
        "/var/db",
        "/private/var/root",
        "/var/root"
    ]

    private static let lowerBlockedSystemRoots: [String] = blockedSystemRoots.map { $0.lowercased() }

    private static let blockedPersonalUserSubtrees: [String] = [
        "Desktop",
        "Documents",
        "Downloads",
        "Pictures",
        "Movies",
        "Music",
        "Public"
    ]

    /// 这些敏感目录及其下所有子项永不允许扫描或清理
    private static let blockedSensitiveUserSubtrees: [String] = [
        ".ssh",
        ".gnupg",
        ".aws",
        ".kube",
        ".docker",
        "Library/Keychains",
        "Library/Preferences",
        "Library/Cookies",
        "Library/HTTPStorages",
        "Library/Accounts",
        "Library/Mail",
        "Library/Messages",
        "Library/Safari",
        "Library/Application Support/AddressBook"
    ]

    /// 这些顶层目录、AI 客户端根目录及会话总目录本身不能被整体勾选/清理
    private static let blockedExactUserRoots: [String] = [
        "Desktop",
        "Documents",
        "Downloads",
        "Pictures",
        "Movies",
        "Music",
        "Public",
        "Applications",
        "Library",
        "Library/Application Support",
        "Library/Caches",
        "Library/Logs",
        ".config",
        ".local",
        ".local/share",
        ".cache"
    ]

    private static let systemProtectedStorageNames: Set<String> = [
        "keychains", ".ssh", ".gnupg"
    ]

    private static let hardProtectedStorageNames: Set<String> = [
        "local storage", "session storage", "indexeddb", "webstorage", "globalstorage",
        "workspacestorage", "httpstorages", "cookies"
    ]


    /// 用户知识库、配置与扩展数据目录名（在 ~/Library/Caches/ 系统缓存目录之外严格受保护，
    /// 避免误伤用户配置与项目记忆，同时允许清理 ~/Library/Caches 下 Sparkle 等自动更新器遗留的临时安装包缓存）
    private static let userDataProtectedDirectoryNames: Set<String> = [
        "databases",
        "database",
        "memory",
        "memories",
        "memories_v2",
        "projects",
        "skills",
        "commands",
        "hooks",
        "plugins",
        "extensions"
    ]

    private static let credentialFileNames: Set<String> = [
        "auth.json",
        "auth.lock",
        "credentials.json",
        "credentials",
        ".credentials.yaml",
        "oauth_creds.json",
        "google_accounts.json",
        "trae-jwt-token",
        "zcode-auth-store.dat",
        "inner-provider-api-keys.dat",
        ".env",
        ".netrc",
        ".npmrc",
        ".pypirc",
        "id_rsa",
        "id_rsa.pub",
        "id_ed25519",
        "id_ed25519.pub",
        "known_hosts",
        "authorized_keys",
        "token.json",
        "tokens.json",
        "secrets.json",
        "cookies",
        "singletoncookie",
        "local state",
        "login data",
        "login data for account"
    ]

    /// 普通清理保护的配置与核心状态文件名。
    private static let protectedFileNames: Set<String> = [
        "daemon.id",
        "preferences",
        "settings.json",
        "setting.json",
        "settings.yaml",
        "public_config.json",
        "automations.json",
        "config.json",
        "config.toml",
        "config.yaml",
        "config.yml",
        "models.json",
        "models-store.json",
        "mcp.json",
        "mcp-config.json",
        "argv.json",
        "keybindings.json",
        "agents.md",
        "memory.md",
        "history.jsonl",
        "installation_id"
    ]

    private static let credentialFilePrefixes = [".env.", "auth.json."]
    private static let protectedFilePrefixes = ["config.toml.", "settings.json."]

    private static let credentialKeywords: [String] = [
        "api_key",
        "apikey",
        "api-key",
        "secret",
        "credential",
        "private_key",
        "private-key",
        "oauth",
        "access_token",
        "refresh_token",
        "id_token",
        "keychain",
        "passwd",
        "password"
    ]

    private static let mainDatabaseNames: Set<String> = [
        "state.vscdb", "state.vscdb.backup"
    ]
    private static let protectedClientConfigNames = Set(BuiltInDataProtection.paths(kind: .configName).map { $0.lowercased() })
    private static let protectedClientDatabaseNames = Set(BuiltInDataProtection.paths(kind: .databaseName).map { $0.lowercased() })

    private static let databaseSidecarSuffixes = ["-wal", "-shm", "-journal"]
    private static let protectedDatabaseExtensions: Set<String> = ["sqlite", "sqlite3", "vscdb", "db", "realm"]

    private static let credentialExtensions: Set<String> = [
        "keychain", "keychain-db", "pem", "p12", "pfx", "key", "jks", "keystore", "kdbx"
    ]

    /// 纯静态媒体、字体、样式表或已编译二进制扩展名：跳过凭据子串模糊匹配，避免误伤图标/字体缓存，
    /// 仍受精确文件名、前缀与密钥扩展名硬拦截约束。
    private static let nonCredentialStaticAssetExtensions: Set<String> = [
        "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "icns", "bmp",
        "woff", "woff2", "ttf", "otf", "eot",
        "css", "scss", "less", "map",
        "o", "a", "rlib", "wasm",
        "mp3", "mp4", "wav", "mov", "avi", "mkv", "pdf"
    ]

    private static func isNonCredentialStaticAsset(_ lowerBaseName: String) -> Bool {
        if lowerBaseName.hasSuffix(".d.ts") {
            return true
        }
        return nonCredentialStaticAssetExtensions.contains(PlatformPath.pathExtension(lowerBaseName))
    }

    /// 常见可重建第三方依赖缓存目录（其内部的 `.git` 不视为用户嵌套仓库）。
    private static let rebuildableDependencyCacheAncestors: Set<String> = [
        "node_modules", ".pnpm", ".pnpm-store", "pods", "carthage", "bower_components",
        "deriveddata", ".venv", "venv", ".tox", ".nox"
    ]

    /// 常见可重建构建产物、编译索引与依赖目录（`.repoWorktree` 下不对其内部文件应用凭据关键词/客户端存储名启发式拦截）。
    private static let rebuildableBuildArtifactAncestors: Set<String> = [
        ".build", ".swiftpm", "deriveddata", "pods", "carthage",
        "node_modules", ".pnpm", ".pnpm-store", "bower_components", "vendor",
        "target", ".gradle", ".mvn",
        "dist", "build", "out",
        ".next", ".nuxt", ".svelte-kit", ".astro", ".output", ".turbo", ".vite",
        ".parcel-cache", ".angular", ".cache", ".webpack", ".rollup.cache",
        "coverage", ".nyc_output", "playwright-report", "test-results",
        ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".eggs"
    ]
}

// MARK: - 卸载专用校验

extension SafetyGuard {
    /// 卸载时允许移走的 `~/Library` 敏感目录的直接子项（偏好 plist、HTTP 存储、Cookie），仅限声明过的精确路径。
    private static let uninstallResidueParents: [String] = [
        "Library/Preferences", "Library/HTTPStorages", "Library/Cookies"
    ]

    /// 卸载模式下仍绝不允许整体移除的通用目录（精确匹配）。客户端自身的根目录（如 `~/.cursor`）在卸载模式下允许。
    private static let uninstallForbiddenUserRoots: [String] = [
        "Desktop", "Documents", "Downloads", "Pictures", "Movies", "Music", "Public",
        "Applications", "Library", "Library/Application Support", "Library/Caches", "Library/Logs",
        ".config", ".local", ".local/share", ".cache"
    ]

    /// 校验卸载计划中的单个目标。目标必须来自规则声明（由 `UninstallPlanner` 保证），此处是纵深防御：
    /// - 系统目录、`/Applications` 根、用户主目录、通用用户目录与 `.ssh` / `.gnupg` / `Keychains` 永远拒绝；
    /// - 允许客户端根目录、凭据与主库（由用户在卸载对话框中显式勾选）；
    /// - 符号链接只移除链接本身，绝不穿透；特殊系统节点（Socket/FIFO/设备）拒绝。
    public func validateUninstallTarget(_ url: URL) -> SafetyDecision {
        guard url.isFileURL else { return .blocked("仅支持本地文件路径", key: "safety.localFileOnly") }
        let raw = PlatformPath.normalize(url)
        guard !raw.isEmpty else { return .blocked("无效的路径", key: "safety.invalidPath") }
        if platform.platform == .windows, let detail = windowsReparseBoundary(for: url) {
            return .blocked(reason: detail.reason, localized: detail.localized)
        }

        let caseInsensitive = platform.pathsAreCaseInsensitive
        for path in pathCandidates(for: url) {
            let hard = validateHardProtection(
                path: path,
                allowContainerRoots: true,
                allowClientDataOverride: true,
                allowUninstallClientRoots: true
            )
            guard hard.isAllowed else { return hard }

            let systemCheck = Self.validateSystemPath(path, caseInsensitive: caseInsensitive)
            guard systemCheck.isAllowed else { return systemCheck }

            let comparablePath = caseInsensitive ? path.lowercased() : path
            let homes = caseInsensitive ? lowerHomePathVariants : homePathVariants
            if homes.contains(comparablePath) {
                return .blocked("用户主目录不允许作为卸载目标", key: "safety.homeDirUninstallBlocked")
            }
            for home in homes {
                for relative in Self.blockedSensitiveUserSubtrees {
                    let rel = caseInsensitive ? relative.lowercased() : relative
                    let full = "\(home)/\(rel)"
                    guard comparablePath == full || comparablePath.hasPrefix(full + "/") else { continue }
                    let isResidueParent = Self.uninstallResidueParents.contains(relative)
                    let remainder = comparablePath.dropFirst(full.count + 1)
                    let isDirectChild = comparablePath != full && !remainder.isEmpty && !remainder.contains("/")
                    if isResidueParent && isDirectChild { continue }
                    return .blocked(
                        "系统或隐私敏感目录受保护，禁止卸载清理：~/\(relative)",
                        key: "safety.sensitiveUserUninstallBlocked",
                        params: ["path": .string("~/\(relative)")]
                    )
                }
                for relative in Self.uninstallForbiddenUserRoots {
                    let rel = caseInsensitive ? relative.lowercased() : relative
                    if comparablePath == "\(home)/\(rel)" {
                        return .blocked(
                            "不能整体移除通用目录：~/\(relative)",
                            key: "safety.genericUserRootUninstallBlocked",
                            params: ["path": .string("~/\(relative)")]
                        )
                    }
                }
            }
        }

        switch inspectIdentityForSafety(at: url) {
        case .found(let identity):
            return Self.validateSpecialNode(identity: identity, url: url)
        case .missing:
            return .allowed
        case .blocked(let decision):
            return decision
        }
    }

    /// 移入前复核目标及目录后代：绝不进入符号链接或重解析点，后代中出现系统凭据目录（`.ssh` 等）、
    /// 特殊节点或跨卷嵌套挂载点即拒绝。
    /// 与普通清理不同，客户端自身的凭据与主库属于用户显式勾选的卸载内容，不在此拦截。
    public func validateUninstallTargetRecursively(
        _ url: URL,
        isCancelled: @Sendable () -> Bool = { false }
    ) -> SafetyDecision {
        let base = validateUninstallTarget(url)
        guard base.isAllowed else { return base }
        let rootIdentity: FileIdentity
        switch inspectIdentityForSafety(at: url) {
        case .found(let info):
            guard info.kind == .directory else { return .allowed }
            rootIdentity = info
        case .missing:
            return .allowed
        case .blocked(let decision):
            return decision
        }
        var stack: [URL] = [url]
        while let directory = stack.popLast() {
            if isCancelled() {
                return .blocked("操作已取消，未完成安全检查", key: "safety.cancelled")
            }
            guard let children = try? platform.contentsOfDirectory(at: directory) else {
                return .blocked("无法检查目录内容", key: "safety.cannotInspectDir")
            }
            for child in children {
                if isCancelled() {
                    return .blocked("操作已取消，未完成安全检查", key: "safety.cancelled")
                }
                let name = PlatformPath.lastPathComponent(PlatformPath.normalize(child)).lowercased()
                if Self.systemProtectedStorageNames.contains(name) {
                    return .blocked("目录内包含系统凭据目录：\(name)", key: "safety.dirContainsSystemCred", params: ["name": .string(name)])
                }
                guard let identity = try? platform.identity(at: child) else {
                    return .blocked("无法检查目录内的条目：\(child.lastPathComponent)", key: "safety.cannotInspectDirEntry", params: ["name": .string(child.lastPathComponent)])
                }
                let specialCheck = Self.validateSpecialNode(identity: identity, url: child)
                guard specialCheck.isAllowed else { return specialCheck }
                if identity.kind == .directory && identity.volumeID != rootIdentity.volumeID {
                    return .blocked("跳过跨文件系统或嵌套挂载目录", key: "safety.nestedMount")
                }
                if platform.platform == .windows, identity.kind.isLinkOrReparsePoint {
                    return .blocked("Windows 符号链接或重解析点受保护", key: "safety.windows.reparseProtected")
                }
                if identity.kind == .directory { stack.append(child) }
            }
        }
        return .allowed
    }

    /// Matches `^state(?:_[0-9]+)?\.sqlite$` without NSString regular expressions.
    private static func isCodexStateDatabaseName(_ name: String) -> Bool {
        guard name.hasPrefix("state"), name.hasSuffix(".sqlite") else { return false }
        let middle = name.dropFirst("state".count).dropLast(".sqlite".count)
        if middle.isEmpty { return true }
        guard middle.first == "_" else { return false }
        let digits = middle.dropFirst()
        return !digits.isEmpty && digits.utf8.allSatisfy { $0 >= 48 && $0 <= 57 }
    }
}
