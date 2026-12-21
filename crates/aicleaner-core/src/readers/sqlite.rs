use std::path::Path;

use rusqlite::{Connection, OpenFlags};

use crate::platform::{FileKind, HostPlatformAdapter, PlatformAdapter, PlatformPath};

/// 严格只读、零锁写、零副作用的本地 SQLite 元数据读取器（基于内嵌 `rusqlite` bundled + FTS5，三端一致）。
/// - 始终使用 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_URI | SQLITE_OPEN_NO_MUTEX` + `?mode=ro&immutable=1` 打开；
/// - 绝不创建 `-wal` / `-shm` 文件、绝不修改主库、绝不与运行中的客户端竞争写锁；
/// - 仅在常规非符号链接/非重解析点文件上执行受行数上限约束的 `SELECT` 查询，异常或表结构不匹配时优雅返回空结果。
pub struct ReadOnlySQLiteReader;

impl ReadOnlySQLiteReader {
    pub const DEFAULT_ROW_LIMIT: usize = 10_000;

    /// 打开只读不可变 SQLite 连接，执行只读回调后立即关闭。
    pub fn with_read_only_database<T, F>(
        path: &Path,
        platform: Option<&dyn PlatformAdapter>,
        body: F,
    ) -> Option<T>
    where
        F: FnOnce(&Connection) -> T,
    {
        let host = HostPlatformAdapter::new();
        let platform: &dyn PlatformAdapter = platform.unwrap_or(&host);

        // SQLite's NOFOLLOW applies to ancestors as well. Resolve existing parent aliases
        // (such as macOS /var -> /private/var) while keeping the final component eligible for that check.
        let parent = path.parent()?;
        let leaf = path.file_name()?;
        let canonical_parent = HostPlatformAdapter::canonical_path(parent)?;
        let source = canonical_parent.join(leaf);

        let identity = platform.identity(&source).ok()?;
        if identity.kind != FileKind::Regular {
            return None;
        }

        let uri = Self::make_immutable_read_only_uri(&PlatformPath::file_system_path(&source));
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW;

        let conn = Connection::open_with_flags(&uri, flags).ok()?;
        Some(body(&conn))
    }

    /// 执行受行数上限保护的只读 SQL 查询，按列索引返回每行的字符串值（NULL 列对应 `None`）。
    pub fn query_string_rows(
        conn: &Connection,
        sql: &str,
        column_count: usize,
        row_limit: usize,
    ) -> Vec<Vec<Option<String>>> {
        Self::query_string_rows_cancellable(conn, sql, column_count, row_limit, &|| false)
    }

    /// 可取消版本的只读 SQL 查询。
    pub fn query_string_rows_cancellable(
        conn: &Connection,
        sql: &str,
        column_count: usize,
        row_limit: usize,
        is_cancelled: &dyn Fn() -> bool,
    ) -> Vec<Vec<Option<String>>> {
        let Ok(mut stmt) = conn.prepare(sql) else {
            return Vec::new();
        };
        let Ok(mut rows_iter) = stmt.query([]) else {
            return Vec::new();
        };

        let mut results: Vec<Vec<Option<String>>> = Vec::with_capacity(row_limit.min(256));
        while results.len() < row_limit {
            if is_cancelled() {
                break;
            }
            match rows_iter.next() {
                Ok(Some(row)) => {
                    let mut values = Vec::with_capacity(column_count);
                    for col in 0..column_count {
                        let val = match row.get_ref(col) {
                            Ok(rusqlite::types::ValueRef::Null) => None,
                            Ok(rusqlite::types::ValueRef::Text(bytes)) => {
                                Some(String::from_utf8_lossy(bytes).into_owned())
                            }
                            Ok(rusqlite::types::ValueRef::Integer(i)) => Some(i.to_string()),
                            Ok(rusqlite::types::ValueRef::Real(f)) => Some(f.to_string()),
                            Ok(rusqlite::types::ValueRef::Blob(bytes)) => {
                                Some(String::from_utf8_lossy(bytes).into_owned())
                            }
                            Err(_) => None,
                        };
                        values.push(val);
                    }
                    results.push(values);
                }
                Ok(None) | Err(_) => break,
            }
        }
        results
    }

    /// 按 SQLite URI 规范构造只读不可变 URI（同时兼容 POSIX `/...` 与 Windows `C:\...` -> `file:///C:/...`）。
    pub fn make_immutable_read_only_uri(raw_path: &str) -> String {
        let normalized = PlatformPath::normalize(raw_path);
        let mut escaped = String::with_capacity(normalized.len() + 16);
        for ch in normalized.chars() {
            match ch {
                '%' => escaped.push_str("%25"),
                '?' => escaped.push_str("%3F"),
                '#' => escaped.push_str("%23"),
                other => escaped.push(other),
            }
        }
        if PlatformPath::has_windows_drive_prefix(&normalized) {
            format!("file:///{escaped}?mode=ro&immutable=1")
        } else {
            format!("file:{escaped}?mode=ro&immutable=1")
        }
    }
}
