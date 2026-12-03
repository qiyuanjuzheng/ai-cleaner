#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadOpenCodeIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        let dbURL = homeDirectory.appendingPathComponent(".local/share/opencode/opencode.db")
        ReadOnlySQLiteReader.withReadOnlyDatabase(at: dbURL, platform: platform) { db in
            var rows = ReadOnlySQLiteReader.queryStringRows(
                db: db,
                sql: "SELECT id, SUBSTR(title, 1, 256), directory, path, slug FROM session_v2 LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                columnCount: 5
            )
            if rows.isEmpty {
                // 兼容旧版 OpenCode `session` 表结构
                rows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT id, SUBSTR(title, 1, 256), directory, NULL, NULL FROM session LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                    columnCount: 5
                )
            }
            for row in rows {
                guard let id = Self.nonBlank(row[0]) else { continue }
                let title = row[1].flatMap { Self.sanitizeDatabaseTitle($0) }
                let dirPath = Self.nonBlank(row[2]) ?? Self.nonBlank(row[3])
                let projectName = dirPath.flatMap { Self.projectName(fromPath: $0) }
                let record = SessionRecord(
                    title: title,
                    projectName: projectName,
                    workspacePath: Self.nonBlank(row[2])
                )
                index.register(sessionID: id, workspacePath: dirPath, record: record, preferExisting: true)
                if let slug = Self.nonBlank(row[4]) {
                    index.register(sessionID: slug, record: record, isExactID: false)
                }
            }
        }
    }

    func readOpenCodeSessionDirectory(
        _ dirURL: URL,
        sessionIndex: ClientSessionIndex,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        guard let children = Self.listDirectoryEntries(at: dirURL, skipHidden: true, platform: platform, fileManager: fileManager) else {
            return nil
        }

        let jsonFiles = children.filter { $0.pathExtension.lowercased() == "json" }
        guard !jsonFiles.isEmpty else { return nil }

        if jsonFiles.count == 1, let file = jsonFiles.first {
            let preview = readJSONSessionMetadata(from: file)
            let indexed = preview.sessionID.flatMap { sessionIndex.lookup(sessionID: $0) }
            let title = preview.title ?? indexed?.bestTitle
            let projectName = preview.projectName ?? indexed?.projectName
            guard title != nil || projectName != nil || preview.sessionID != nil else { return nil }
            let displayName = [projectName, title].compactMap { $0 }.joined(separator: " · ")
            return SessionItemMetadata(
                displayName: displayName.isEmpty ? dirURL.lastPathComponent : displayName,
                title: title, projectName: projectName,
                resolvedRecord: SessionRecord(title: title, projectName: projectName, workspacePath: preview.workspacePath),
                resolvedSessionID: preview.sessionID
            )
        }

        var latestTitle: String?
        var projectName: String?
        for file in jsonFiles.prefix(8) {
            let preview = readJSONSessionMetadata(from: file)
            if projectName == nil { projectName = preview.projectName }
            if latestTitle == nil {
                latestTitle = preview.title
                    ?? preview.sessionID.flatMap { sessionIndex.lookup(sessionID: $0)?.bestTitle }
            }
            if projectName != nil && latestTitle != nil { break }
        }

        guard projectName != nil || latestTitle != nil else { return nil }
        let summaryPart = latestTitle.map { "\($0) 等 \(jsonFiles.count) 条会话" } ?? "\(jsonFiles.count) 条会话"
        let displayName = [projectName, summaryPart].compactMap { $0 }.joined(separator: " · ")
        return SessionItemMetadata(displayName: displayName, title: latestTitle, projectName: projectName)
    }
}
