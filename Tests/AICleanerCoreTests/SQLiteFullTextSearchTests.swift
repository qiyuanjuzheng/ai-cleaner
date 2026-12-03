import CSQLite
import XCTest

final class SQLiteFullTextSearchTests: XCTestCase {
    func testBundledSQLiteSearchesConversationTextWithTrigrams() throws {
        var connection: OpaquePointer?
        defer { sqlite3_close(connection) }
        XCTAssertEqual(sqlite3_open(":memory:", &connection), SQLITE_OK)
        let database = try XCTUnwrap(connection)

        let setup = """
            CREATE VIRTUAL TABLE conversations USING fts5(body, tokenize='trigram');
            INSERT INTO conversations(body) VALUES ('排查签名失败的过程'), ('unrelated conversation');
            """
        XCTAssertEqual(sqlite3_exec(database, setup, nil, nil, nil), SQLITE_OK,
                       String(cString: sqlite3_errmsg(database)))

        var query: OpaquePointer?
        defer { sqlite3_finalize(query) }
        XCTAssertEqual(sqlite3_prepare_v2(database,
            "SELECT rowid FROM conversations WHERE conversations MATCH '签名失败'",
            -1, &query, nil), SQLITE_OK, String(cString: sqlite3_errmsg(database)))
        let statement = try XCTUnwrap(query)
        XCTAssertEqual(sqlite3_step(statement), SQLITE_ROW)
        XCTAssertEqual(sqlite3_column_int64(statement, 0), 1)
        XCTAssertEqual(sqlite3_step(statement), SQLITE_DONE)
    }
}
