#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SessionMetadataReader {
    func readCopilotSessionDirectory(
        _ dirURL: URL,
        sessionIndex: ClientSessionIndex,
        fileManager: FileManager
    ) -> SessionItemMetadata? {
        var title: String?
        var projectName: String?
        var workspacePath: String?

        // 1. workspace.yaml（包含 summary: / cwd:）
        let yamlURL = dirURL.appendingPathComponent("workspace.yaml")
        if let data = Self.readBoundedRegularFile(yamlURL, maxBytes: 16_384) {
            let text = String(decoding: data, as: UTF8.self)
            for rawLine in text.split(whereSeparator: \.isNewline) {
                let line = String(rawLine).trimmedHorizontalWhitespace()
                if title == nil, line.hasPrefix("summary:") {
                    title = Self.cleanYAMLValue(String(line.dropFirst("summary:".count)))
                } else if projectName == nil, line.hasPrefix("cwd:") {
                    if let cwd = Self.cleanYAMLValue(String(line.dropFirst("cwd:".count))) {
                        workspacePath = cwd
                        projectName = Self.projectName(fromPath: cwd)
                    }
                }
            }
        }

        // 2. events.jsonl 回退
        let eventsURL = dirURL.appendingPathComponent("events.jsonl")
        var snippet: String?
        if (title == nil || projectName == nil), fileManager.fileExists(atPath: PlatformPath.fileSystemPath(for: eventsURL)) {
            let preview = readJSONLPreview(from: eventsURL)
            title = title ?? preview.title
            snippet = preview.summary ?? preview.promptSnippet
            projectName = projectName ?? preview.projectName
            workspacePath = workspacePath ?? preview.workspacePath
        }

        let best = title ?? snippet
        guard best != nil || projectName != nil else { return nil }
        let displayName = [projectName, best ?? "Copilot 会话 (\(Self.extractShortIdentifier(from: dirURL.lastPathComponent)))"]
            .compactMap { $0 }
            .joined(separator: " · ")
        let record = SessionRecord(title: title, projectName: projectName, promptSnippet: snippet, workspacePath: workspacePath)
        return SessionItemMetadata(
            displayName: displayName,
            title: title,
            projectName: projectName,
            resolvedRecord: record,
            resolvedSessionID: nil
        )
    }

    static func cleanYAMLValue(_ raw: String) -> String? {
        var value = raw.trimmedWhitespaceAndNewlines()
        if (value.hasPrefix("\"") && value.hasSuffix("\"")) || (value.hasPrefix("'") && value.hasSuffix("'")) {
            if value.count >= 2 {
                value = String(value.dropFirst().dropLast())
            }
        }
        value = value.trimmedWhitespaceAndNewlines()
        return value.isEmpty ? nil : value
    }
}
