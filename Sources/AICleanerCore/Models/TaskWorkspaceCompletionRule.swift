/// A built-in task workspace marker that also supplies an optional bounded JSON title.
public struct TaskWorkspaceCompletionRule: Codable, Hashable, Sendable {
    let marker: String
    let titleKeys: [String]

    public init(marker: String, titleKeys: [String] = []) {
        self.marker = marker
        self.titleKeys = titleKeys
    }
}
