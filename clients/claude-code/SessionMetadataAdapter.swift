#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func loadClaudeCodeIndex(
        into index: inout ClientSessionIndex,
        homeDirectory: URL,
        safetyGuard: SafetyGuard,
        fileManager: FileManager
    ) {
        let projectsRoot = homeDirectory.appendingPathComponent(".claude/projects")
        guard safetyGuard.validateBuiltInContainer(projectsRoot).isAllowed,
              let projectDirs = Self.listDirectoryEntries(at: projectsRoot, skipHidden: false, platform: platform, fileManager: fileManager) else {
            return
        }

        for dir in projectDirs {
            if Task.isCancelled { break }
            guard Self.isDirectoryNonSymlink(dir, platform: platform) else { continue }
            let idxFile = dir.appendingPathComponent("sessions-index.json")
            guard let data = Self.readBoundedRegularFile(idxFile, maxBytes: 1_048_576, platform: platform),
                  let root = Self.parseJSON(data),
                  let entries = root["entries"] as? [[String: Any]] else {
                continue
            }
            let fallbackProject = (root["originalPath"] as? String).flatMap { Self.projectName(fromPath: $0) }
                ?? Self.decodeEncodedProjectName(dir.lastPathComponent)

            for entry in entries {
                guard let sessionID = Self.nonBlank(entry["sessionId"]) else { continue }
                let summary = Self.nonBlank(entry["summary"])
                let firstPrompt = (entry["firstPrompt"] as? String).flatMap { Self.sanitizePromptSnippet($0) }
                let projectPath = Self.nonBlank(entry["projectPath"]) ?? Self.nonBlank(root["originalPath"])
                let projectName = projectPath.flatMap { Self.projectName(fromPath: $0) } ?? fallbackProject
                let record = SessionRecord(
                    title: nil,
                    projectName: projectName,
                    promptSnippet: firstPrompt,
                    summary: summary,
                    workspacePath: projectPath
                )
                index.register(sessionID: sessionID, workspacePath: projectPath, record: record, preferExisting: true)
            }
        }
    }
}
