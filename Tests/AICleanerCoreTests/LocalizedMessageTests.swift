import Foundation
import XCTest
@testable import AICleanerCore

final class LocalizedMessageTests: XCTestCase {
    func testLocalizedMessageRoundTripsFlatAndNestedParams() throws {
        let inner = LocalizedMessage(
            key: "safety.lockedCredentialFile",
            params: ["name": .string(".env")]
        )
        let outer = LocalizedMessage(
            key: "safety.dirContainsProtected",
            params: [
                "count": .int(2),
                "reason": .message(inner)
            ]
        )

        let data = try JSONEncoder().encode(outer)
        let decoded = try JSONDecoder().decode(LocalizedMessage.self, from: data)
        XCTAssertEqual(decoded, outer)

        let jsonObject = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(jsonObject["key"] as? String, "safety.dirContainsProtected")
        let params = try XCTUnwrap(jsonObject["params"] as? [String: Any])
        XCTAssertEqual(params["count"] as? Int, 2)
        let nested = try XCTUnwrap(params["reason"] as? [String: Any])
        XCTAssertEqual(nested["key"] as? String, "safety.lockedCredentialFile")
    }

    func testEmptyParamsNormalizesToNil() throws {
        let message = LocalizedMessage(key: "safety.invalidFileName", params: [:])
        XCTAssertNil(message.params)
    }

    func testSafetyGuardEmitsLocalizedMessageForProtectedTargets() throws {
        let guarder = SafetyGuard()
        let homeDecision = guarder.validateTarget(guarder.homeDirectory)
        XCTAssertFalse(homeDecision.isAllowed)
        XCTAssertEqual(homeDecision.localizedReason?.key, "safety.homeDirBlocked")

        let credDecision = guarder.validateEntry(
            url: guarder.homeDirectory.appendingPathComponent("tmp/.env"),
            isDirectory: false
        )
        XCTAssertEqual(credDecision.localizedReason?.key, "safety.lockedCredentialFile")
        XCTAssertEqual(credDecision.localizedReason?.params?["name"], .string(".env"))
    }
}
