#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadAntigravityIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        let dbPaths = [
            homeDirectory.appendingPathComponent(".gemini/antigravity/conversation_summaries.db"),
            homeDirectory.appendingPathComponent(".gemini/antigravity-cli/conversation_summaries.db")
        ]
        for dbURL in dbPaths {
            ReadOnlySQLiteReader.withReadOnlyDatabase(at: dbURL, platform: platform) { db in
                let summaryRows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT conversation_id, SUBSTR(title, 1, 256), SUBSTR(preview, 1, 256), SUBSTR(workspace_uris, 1, 1024), project_id FROM conversation_summaries LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                    columnCount: 5
                )
                for row in summaryRows {
                    guard let convID = Self.nonBlank(row[0]) else { continue }
                    let title = row[1].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let preview = row[2].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let workspaceInfo = Self.parseWorkspaceURIs(row[3])
                    let projectName = workspaceInfo.projectName ?? Self.nonBlank(row[4]).flatMap { Self.readableProjectToken($0) }
                    let record = SessionRecord(
                        title: title,
                        projectName: projectName,
                        promptSnippet: preview,
                        workspacePath: workspaceInfo.path
                    )
                    index.register(sessionID: convID, record: record, projectConflict: workspaceInfo.conflict)
                }

                // FTS 表作为标题/工作区/首条提问补充（尤其适用于 antigravity-cli）
                let ftsRows = ReadOnlySQLiteReader.queryStringRows(
                    db: db,
                    sql: "SELECT conversation_id, SUBSTR(title, 1, 256), SUBSTR(workspace, 1, 256), SUBSTR(project, 1, 256), SUBSTR(user_body, 1, 256) FROM conversations_fts LIMIT \(ReadOnlySQLiteReader.defaultRowLimit)",
                    columnCount: 5
                )
                for row in ftsRows {
                    guard let convID = Self.nonBlank(row[0]) else { continue }
                    let title = row[1].flatMap { Self.sanitizeDatabaseTitle($0) }
                    let project = Self.nonBlank(row[3]).flatMap { Self.projectName(fromPath: $0) }
                        ?? Self.nonBlank(row[2]).flatMap { Self.projectName(fromPath: $0) }
                    let userSnippet = row[4].flatMap { Self.sanitizePromptSnippet($0) }
                    let record = SessionRecord(
                        title: title,
                        projectName: project,
                        promptSnippet: userSnippet
                    )
                    index.register(sessionID: convID, record: record, preferExisting: true)
                }
            }
        }
    }

    func readGeminiTmpMetadata(
        in dirURL: URL,
        sessionIndex: ClientSessionIndex,
        ruleExplanation: String,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        var projectName: String?
        let projectRootFile = dirURL.appendingPathComponent(".project_root")
        if let data = Self.readBoundedRegularFile(projectRootFile, maxBytes: 4096),
           let rootPath = Self.nonBlank(String(decoding: data, as: UTF8.self)) {
            projectName = Self.projectName(fromPath: rootPath)
        }

        let chatsDir = dirURL.appendingPathComponent("chats")
        var sessionTitle: String?
        var sessionSnippet: String?
        if let chatFiles = Self.listDirectoryEntries(at: chatsDir, skipHidden: true, platform: platform, fileManager: fileManager) {
            for file in chatFiles.filter({ $0.pathExtension.lowercased() == "json" }).prefix(4) {
                let preview = readJSONSessionMetadata(from: file)
                sessionTitle = sessionTitle ?? preview.title
                sessionSnippet = sessionSnippet ?? preview.promptSnippet ?? preview.summary
                if projectName == nil { projectName = preview.projectName }
                if sessionTitle != nil || sessionSnippet != nil { break }
            }
        }

        if let best = sessionTitle ?? sessionSnippet {
            return SessionItemMetadata(
                displayName: "临时会话 · \([projectName, best].compactMap { $0 }.joined(separator: " · "))",
                title: best,
                projectName: projectName,
                safetyNoteOverride: ruleExplanation
            )
        }
        if let projectName {
            return SessionItemMetadata(
                displayName: "临时会话 · \(projectName)",
                title: nil,
                projectName: projectName,
                safetyNoteOverride: ruleExplanation
            )
        }
        return nil
    }
}
