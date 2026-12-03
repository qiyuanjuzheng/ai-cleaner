/// Key inspection for configuration objects whose schemas disallow unknown and null fields.
struct ClientPackField: CodingKey {
    let stringValue: String
    let intValue: Int? = nil

    init(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }

    static func validate<Key: CodingKey & CaseIterable>(_ keys: Key.Type, in decoder: Decoder) throws {
        let object = try decoder.container(keyedBy: Self.self)
        let allowed = Set(Key.allCases.map(\.stringValue))
        for key in object.allKeys {
            guard allowed.contains(key.stringValue), try !object.decodeNil(forKey: key) else {
                throw DecodingError.dataCorruptedError(
                    forKey: key, in: object, debugDescription: "Unknown or null client pack field"
                )
            }
        }
    }

    static func isPortableComponent(_ name: String) -> Bool {
        let alphanumeric = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
        let allowed = alphanumeric + "._-"
        return (2...64).contains(name.utf8.count)
            && name.utf8.allSatisfy { allowed.utf8.contains($0) }
            && name.utf8.contains { alphanumeric.utf8.contains($0) }
    }
}
