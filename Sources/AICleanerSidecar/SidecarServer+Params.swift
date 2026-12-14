import AICleanerCore
import CPlatformSupport
import Dispatch
#if canImport(FoundationEssentials)
import FoundationEssentials
#else
import Foundation
#endif

extension SidecarServer {
    func directoryURL(_ params: [String: RPCValue]) throws -> URL {
        let path = try requiredString("path", in: params)
        let normalized = PlatformPath.normalize(path)
        let isAbsolute: Bool
        if platform.platform == .windows {
            isAbsolute = normalized.hasPrefix("//") ||
                (path.utf8.count > 2 && PlatformPath.hasWindowsDrivePrefix(normalized))
        } else {
            isAbsolute = path.hasPrefix("/")
        }
        guard isAbsolute, !path.contains("\0") else {
            throw RPCError(-32011, "Invalid path", name: "INVALID_PATH")
        }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    func requiredItem(_ id: String, in scan: Session) throws -> CleanableItem {
        guard let item = scan.itemsByID[id] else { throw RPCError.invalidParams }
        return item
    }

    func requiredIDs(_ key: String, in params: [String: RPCValue]) throws -> [String] {
        guard let values = params[key]?.array, values.count <= 500 else { throw RPCError.invalidParams }
        return try values.map {
            guard let id = $0.string, !id.isEmpty else { throw RPCError.invalidParams }
            return id
        }
    }

    func requiredUUID(_ key: String, in params: [String: RPCValue]) throws -> UUID {
        guard let id = UUID(uuidString: try requiredString(key, in: params)) else { throw RPCError.invalidParams }
        return id
    }

    func requiredString(_ key: String, in params: [String: RPCValue]) throws -> String {
        guard let value = params[key]?.string, !value.isEmpty else { throw RPCError.invalidParams }
        return value
    }

    func optionalString(_ key: String, in params: [String: RPCValue]) throws -> String? {
        guard let value = params[key], value != .null else { return nil }
        guard let string = value.string else { throw RPCError.invalidParams }
        return string
    }

    func optionalInt(_ key: String, in params: [String: RPCValue]) throws -> Int? {
        guard let value = params[key], value != .null else { return nil }
        guard let int = value.int else { throw RPCError.invalidParams }
        return int
    }

    func optionalEnum<T: RawRepresentable>(_ key: String, in params: [String: RPCValue]) throws -> T? where T.RawValue == String {
        guard let value = try optionalString(key, in: params) else { return nil }
        guard let decoded = T(rawValue: value) else { throw RPCError.invalidParams }
        return decoded
    }

    func optionalBool(_ key: String, in params: [String: RPCValue]) throws -> Bool? {
        guard let value = params[key], value != .null else { return nil }
        guard let flag = value.bool else { throw RPCError.invalidParams }
        return flag
    }

    func optionalStringSet(_ key: String, in params: [String: RPCValue]) throws -> Set<String> {
        guard let value = params[key], value != .null else { return [] }
        guard let items = value.array, items.count <= 1000 else { throw RPCError.invalidParams }
        var result: Set<String> = []
        result.reserveCapacity(items.count)
        for item in items {
            guard let string = item.string, !string.isEmpty else { throw RPCError.invalidParams }
            result.insert(string)
        }
        return result
    }

    func optionalEnumSet<T: RawRepresentable & Hashable>(_ key: String, in params: [String: RPCValue]) throws -> Set<T> where T.RawValue == String {
        guard let value = params[key], value != .null else { return [] }
        guard let items = value.array, items.count <= 64 else { throw RPCError.invalidParams }
        var result: Set<T> = []
        for item in items {
            guard let raw = item.string, let decoded = T(rawValue: raw) else { throw RPCError.invalidParams }
            result.insert(decoded)
        }
        return result
    }

    func withStorage<Value>(_ operation: () throws -> Value) throws -> Value {
        do { return try operation() } catch { throw RPCError.storage(error) }
    }

    func safetyBlocked(_ reason: String, localized: LocalizedMessage? = nil) -> RPCError {
        RPCError(-32010, "Safety check blocked the item", name: "SAFETY_BLOCKED", reason: reason, localizedMessage: localized)
    }

    func response(id: RPCValue, key: String, value: RPCValue) -> RPCValue {
        .object(["jsonrpc": .string("2.0"), "id": id, key: value])
    }

    func fail(_ error: RPCError, id: RPCValue) {
        emit(response(id: id, key: "error", value: error.value))
    }

    func notify(_ method: String, params: RPCValue) {
        emit(.object(["jsonrpc": .string("2.0"), "method": .string(method), "params": params]))
    }
}
