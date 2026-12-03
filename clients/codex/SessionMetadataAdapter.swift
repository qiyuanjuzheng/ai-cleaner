#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadCodexIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        // 1. 优先读取 `.codex/session_index.jsonl`（用户重命名/保存的 thread_name 拥有最高优先级）
        let indexURL = homeDirectory.appendingPathComponent(".codex/session_index.jsonl")
        if safetyGuard.validateBuiltInContainer(indexURL).isAllowed {
            let titles = readCodexTitles(from: indexURL)
            for (uuid, title) in titles {
                index.register(
                    sessionID: uuid.uuidString,
                    record: SessionRecord(title: title),
                    preferExisting: false
                )
            }
        }

        // 2. 严格只读回退读取 `.codex/state_*.sqlite`（优先最新版本号，仅作未命中 session_index 时的补充）
        let codexRoot = homeDirectory.appendingPathComponent(".codex")
        if let stateDB = Self.findLatestCodexStateDB(in: codexRoot, platform: platform, fileManager: fileManager) {
            ReadOnlySQLiteReader.withReadOnlyDatabase(at: stateDB, platform: platform) { db in
                var rows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT id, SUBSTR(title, 1, 512), cwd, SUBSTR(source, 1, 512), SUBSTR(first_user_message, 1, 256) FROM threads LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                    columnCount: 5
                )
                if rows.isEmpty {
                    // 兼容旧版 Codex state_*.sqlite（不含 source / first_user_message 列）
                    rows = ReadOnlySQLiteReader.queryStringRows(
                        db: db,
                        sql: "SELECT id, SUBSTR(title, 1, 512), cwd, NULL, NULL FROM threads LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                        columnCount: 5
                    )
                }

                var subagentLinks: [(childID: String, parentID: String, cwd: String?)] = []
                for row in rows {
                    guard let id = Self.nonBlank(row[0]) else { continue }
                    let cleanedTitle = row[1].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let cwd = Self.nonBlank(row[2])
                    let firstPrompt = row[4].flatMap { Self.sanitizePromptSnippet($0) }
                    let projectName = cwd.flatMap { Self.projectName(fromPath: $0) }
                    let record = SessionRecord(
                        title: cleanedTitle,
                        projectName: projectName,
                        promptSnippet: firstPrompt,
                        workspacePath: cwd
                    )
                    // preferExisting = true，确保绝不覆盖 session_index.jsonl 中的标题
                    index.register(sessionID: id, record: record, preferExisting: true)
                    if let cwd {
                        let mergedRecord = index.lookup(sessionID: id) ?? record
                        index.register(workspacePath: cwd, record: mergedRecord, preferExisting: true)
                    }

                    if let sourceRaw = Self.nonBlank(row[3]),
                       let parentID = Self.extractParentThreadID(fromSourceJSON: sourceRaw) {
                        subagentLinks.append((childID: id, parentID: parentID, cwd: cwd))
                    }
                }

                // 为子代理会话回溯父会话标题（最多追溯 4 层防环），避免子代理会话与生成的图片缓存缺少可读标题
                let parentMap = Dictionary(
                    subagentLinks.map { ($0.childID.lowercased(), $0.parentID.lowercased()) },
                    uniquingKeysWith: { first, _ in first }
                )
                for link in subagentLinks {
                    if index.lookup(sessionID: link.childID)?.title != nil {
                        continue
                    }
                    var cursor = link.parentID.lowercased()
                    var visited: Set<String> = [link.childID.lowercased()]
                    var resolvedParent: SessionRecord?
                    for _ in 0..<4 {
                        if visited.contains(cursor) { break }
                        visited.insert(cursor)
                        if let parentRecord = index.lookup(sessionID: cursor), parentRecord.bestTitle != nil {
                            resolvedParent = parentRecord
                            break
                        }
                        if let nextParent = parentMap[cursor] {
                            cursor = nextParent
                        } else {
                            break
                        }
                    }
                    if let resolvedParent, let parentTitle = resolvedParent.bestTitle {
                        let projectName = link.cwd.flatMap { Self.projectName(fromPath: $0) } ?? resolvedParent.projectName
                        let record = SessionRecord(
                            title: Self.formatSubagentTitle(parentTitle),
                            projectName: projectName,
                            workspacePath: link.cwd ?? resolvedParent.workspacePath
                        )
                        index.register(sessionID: link.childID, record: record, isExactID: false)
                    }
                }
            }
        }
    }

    func readCodexMulticaSessionDirectory(
        _ dirURL: URL,
        sessionIndex: ClientSessionIndex,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        let rollouts = Self.findBoundedMetadataFiles(
            in: dirURL,
            maxDepth: 5,
            maxFiles: 8,
            extensions: ["jsonl", "zst"],
            fileManager: fileManager
        ).filter { $0.lastPathComponent.hasPrefix("rollout-") }

        guard !rollouts.isEmpty else { return nil }
        var projectName: String?
        var latestTitle: String?
        var latestSnippet: String?

        for file in rollouts {
            let meta = rolloutSessionMetadata(fileURL: file, sessionIndex: sessionIndex)
            if projectName == nil { projectName = meta.projectName }
            if latestTitle == nil { latestTitle = meta.title }
            if latestSnippet == nil {
                latestSnippet = meta.resolvedRecord?.bestTitle
            }
            if projectName != nil && (latestTitle != nil || latestSnippet != nil) {
                break
            }
        }

        let lead = latestTitle ?? latestSnippet
        guard projectName != nil || lead != nil else { return nil }
        let suffix = rollouts.count > 1 ? " 等 \(rollouts.count)+ 条代理会话" : ""
        let label = lead.map { "\($0)\(suffix)" } ?? "工作区代理会话"
        let displayName = [projectName, label].compactMap { $0 }.joined(separator: " · ")
        return SessionItemMetadata(displayName: displayName, title: latestTitle, projectName: projectName)
    }

    static func findLatestCodexStateDB(
        in codexRoot: URL,
        platform: (any PlatformAdapter)? = nil,
        fileManager: FileManager
    ) -> URL? {
        guard let entries = listDirectoryEntries(at: codexRoot, skipHidden: true, platform: platform, fileManager: fileManager) else {
            return nil
        }

        var bestURL: URL?
        var bestVersion = -1
        for url in entries {
            let name = url.lastPathComponent
            guard name.hasPrefix("state"), name.hasSuffix(".sqlite") else { continue }
            guard isRegularNonSymlink(url, platform: platform) else { continue }
            let stem = String(name.dropLast(".sqlite".count))
            let version: Int
            if stem == "state" {
                version = 0
            } else if stem.hasPrefix("state_"), let v = Int(stem.dropFirst("state_".count)) {
                version = v
            } else {
                continue
            }
            if version > bestVersion {
                bestVersion = version
                bestURL = url
            }
        }
        return bestURL
    }

    func readCodexTitles(from url: URL) -> [UUID: String] {
        guard let handle = Self.openRegularFile(url, platform: platform) else { return [:] }
        defer { handle.close() }

        var titles: [UUID: String] = [:]
        var pendingLine = Data()
        func consumeLine() {
            guard pendingLine.count <= Self.headChunkBytes, !pendingLine.isEmpty,
                  let entry = Self.parseJSON(pendingLine),
                  let id = (entry["id"] as? String).flatMap(UUID.init(uuidString:)),
                  let name = entry["thread_name"] as? String else { return }
            titles[id] = Self.nonBlank(name)
        }

        // 索引为追加写入格式。按行读完整索引即可匹配较早的归档，同一 ID 以最后一条为准。
        while !Task.isCancelled,
              let chunk = handle.read(upToCount: Self.headChunkBytes), !chunk.isEmpty {
            for (index, part) in chunk.split(separator: 0x0A, omittingEmptySubsequences: false).enumerated() {
                if index > 0 {
                    consumeLine()
                    pendingLine.removeAll(keepingCapacity: true)
                }
                if pendingLine.count <= Self.headChunkBytes {
                    pendingLine.append(contentsOf: part)
                }
            }
        }
        consumeLine()
        return titles
    }

    private static func extractParentThreadID(fromSourceJSON raw: String) -> String? {
        guard raw.contains("parent_thread_id"),
              let data = raw.data(using: .utf8),
              let json = parseJSON(data) else {
            return nil
        }
        return extractParentThreadID(fromSourceObject: json)
    }
}
