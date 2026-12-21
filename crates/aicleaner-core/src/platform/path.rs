use std::path::{Path, PathBuf};

use crate::platform::PlatformAdapter;

/// Platform-aware pure-Rust path normalization and inspection utilities
/// (1:1 port of Swift `PlatformPath`, compatible with POSIX, Windows, UNC, and `\\?\` paths).
pub struct PlatformPath;

impl PlatformPath {
    /// Returns true if `raw` is an absolute path (POSIX `/...`, Windows `C:\...` / `C:/...` / `/C:/...`,
    /// UNC `\\server\share`, or Win32 extended-length `\\?\...`).
    pub fn is_absolute(raw: &str) -> bool {
        if raw.is_empty() {
            return false;
        }
        if raw.starts_with('/') || raw.starts_with('\\') {
            return true;
        }
        Self::has_windows_drive_prefix(raw)
    }

    /// Converts a `Path` to a UTF-8 string representation for platform calls and wire DTOs.
    pub fn file_system_path(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    /// Normalizes a `Path` into the canonical `/`-separated comparison form.
    pub fn normalize_path(path: &Path) -> String {
        Self::normalize(&Self::file_system_path(path))
    }

    /// Normalizes any POSIX or Windows path string into a canonical `/`-separated comparison path.
    /// Strips `\\?\` / `\\?\UNC\`, handles `/C:/...`, normalizes drive letter to uppercase,
    /// removes trailing slashes (except root), and collapses `.` and `..`.
    pub fn normalize(raw: &str) -> String {
        if raw.is_empty() {
            return String::new();
        }

        let windows_path = raw.starts_with('\\')
            || Self::has_windows_drive_prefix(raw)
            || (raw.starts_with('/') && Self::has_windows_drive_prefix(&raw[1..]))
            || raw.starts_with("//?/");

        let mut s = if windows_path {
            raw.replace('\\', "/")
        } else {
            raw.to_string()
        };

        // Strip Windows extended-length prefix `\\?\` / `\\?\UNC\` (byte-checked to avoid UTF-8 boundary panics)
        if let Some(after_prefix) = s.strip_prefix("//?/") {
            if after_prefix
                .as_bytes()
                .get(..4)
                .is_some_and(|b| b.eq_ignore_ascii_case(b"unc/"))
            {
                s = format!("//{}", &after_prefix[4..]);
            } else {
                s = after_prefix.to_string();
            }
        }

        // Handle `/C:/...` form (e.g., from Swift URL.path on Windows)
        if s.len() >= 3 && s.starts_with('/') && Self::has_windows_drive_prefix(&s[1..]) {
            s = s[1..].to_string();
        }

        let (root, remainder): (String, String) = if Self::has_windows_drive_prefix(&s) {
            let drive = s.as_bytes()[0].to_ascii_uppercase() as char;
            let root = format!("{drive}:/");
            let after_colon = &s[2..];
            let rem = after_colon.strip_prefix('/').unwrap_or(after_colon);
            (root, rem.to_string())
        } else if let Some(body) = s.strip_prefix("//") {
            let parts: Vec<&str> = body.split('/').filter(|p| !p.is_empty()).collect();
            if parts.len() >= 2 {
                let root = format!("//{}/{}", parts[0], parts[1]);
                let rem = parts[2..].join("/");
                (root, rem)
            } else {
                let root = format!("//{}", parts.join("/"));
                (root, String::new())
            }
        } else if let Some(rem) = s.strip_prefix('/') {
            ("/".to_string(), rem.to_string())
        } else {
            (String::new(), s)
        };

        let mut stack: Vec<&str> = Vec::new();
        for component in remainder.split('/').filter(|c| !c.is_empty()) {
            if component == "." {
                continue;
            }
            if component == ".." {
                if let Some(&last) = stack.last() {
                    if last != ".." {
                        stack.pop();
                        continue;
                    }
                }
                if root.is_empty() {
                    stack.push("..");
                }
                continue;
            }
            stack.push(component);
        }

        if root.is_empty() {
            return if stack.is_empty() {
                ".".to_string()
            } else {
                stack.join("/")
            };
        }
        if stack.is_empty() {
            return root;
        }
        let joined = stack.join("/");
        if root.ends_with('/') {
            format!("{root}{joined}")
        } else {
            format!("{root}/{joined}")
        }
    }

    /// Returns true if a normalized path is a filesystem root (`/`, `C:/`, or UNC root `//server/share`).
    pub fn is_root(normalized: &str) -> bool {
        if normalized.is_empty() || normalized == "/" {
            return true;
        }
        if normalized.len() == 3
            && Self::has_windows_drive_prefix(normalized)
            && normalized.ends_with(":/")
        {
            return true;
        }
        if let Some(rest) = normalized.strip_prefix("//") {
            let parts = rest.split('/').filter(|p| !p.is_empty()).count();
            return parts <= 2;
        }
        false
    }

    /// Returns the parent of a normalized path, or `None` if already at root.
    pub fn parent(normalized: &str) -> Option<String> {
        if Self::is_root(normalized) {
            return None;
        }
        let last_slash = normalized.rfind('/')?;

        if normalized.starts_with('/') && !normalized.starts_with("//") {
            if last_slash == 0 {
                return Some("/".to_string());
            }
            return Some(normalized[..last_slash].to_string());
        }

        if Self::has_windows_drive_prefix(normalized) {
            if last_slash == 2 {
                return Some(normalized[..3].to_string());
            }
            return Some(normalized[..last_slash].to_string());
        }

        Some(normalized[..last_slash].to_string())
    }

    /// Walks all non-root ancestor directories bottom-up (excluding self and root `/` / `C:/`).
    pub fn for_each_ancestor<F: FnMut(&str)>(normalized: &str, mut visit: F) {
        let mut current = normalized.to_string();
        while let Some(parent_path) = Self::parent(&current) {
            if Self::is_root(&parent_path) {
                break;
            }
            visit(&parent_path);
            current = parent_path;
        }
    }

    /// Produces a platform-case-aware comparison key.
    pub fn comparison_key(path: &str, case_insensitive: bool) -> String {
        let normalized = Self::normalize(path);
        if case_insensitive {
            normalized.to_lowercase()
        } else {
            normalized
        }
    }

    /// Returns true if `path` equals `root` or is strictly inside `root` (respecting segment boundaries).
    pub fn is_equal_or_descendant(path: &str, root: &str, case_insensitive: bool) -> bool {
        let p = Self::comparison_key(path, case_insensitive);
        let r = Self::comparison_key(root, case_insensitive);
        if p.is_empty() || r.is_empty() {
            return false;
        }
        if p == r {
            return true;
        }
        if r.ends_with('/') {
            p.starts_with(&r)
        } else {
            p.starts_with(&format!("{r}/"))
        }
    }

    /// Extracts the final path component.
    pub fn last_path_component(raw: &str) -> String {
        let normalized = Self::normalize(raw);
        if Self::is_root(&normalized) {
            return normalized;
        }
        match normalized.rfind('/') {
            Some(idx) => normalized[idx + 1..].to_string(),
            None => normalized,
        }
    }

    /// Extracts file extension without leading `.` (matches `PlatformPath.pathExtension`).
    pub fn path_extension(file_name: &str) -> String {
        let name = Self::last_path_component(file_name);
        match name.rfind('.') {
            Some(dot) if dot > 0 && dot + 1 < name.len() => name[dot + 1..].to_string(),
            _ => String::new(),
        }
    }

    /// Strips the last file extension (matches `PlatformPath.deletingPathExtension`).
    pub fn deleting_path_extension(file_name: &str) -> String {
        let trimmed = file_name.trim_end_matches(['/', '\\']);
        let sep_idx = trimmed.rfind(['/', '\\']).map(|i| i + 1).unwrap_or(0);
        let base = &trimmed[sep_idx..];
        if base.is_empty() || base == "." || base == ".." {
            return file_name.to_string();
        }
        match base.rfind('.') {
            Some(dot) if dot > 0 && dot + 1 < base.len() => {
                trimmed[..sep_idx + dot].to_string()
            }
            _ => file_name.to_string(),
        }
    }

    /// Converts a normalized path back to a native `PathBuf`.
    pub fn to_path_buf(normalized: &str) -> PathBuf {
        #[cfg(windows)]
        {
            if Self::has_windows_drive_prefix(normalized) || normalized.starts_with("//") {
                return PathBuf::from(normalized.replace('/', "\\"));
            }
        }
        PathBuf::from(normalized)
    }

    /// Normalizes a workspace path from session metadata; resolves symlinks only if it exists on disk.
    pub fn normalize_workspace_path(
        raw: Option<&str>,
        platform: Option<&dyn PlatformAdapter>,
    ) -> Option<String> {
        let raw = raw?;
        if raw.is_empty() || raw.contains('\0') || !Self::is_absolute(raw) {
            return None;
        }
        let lexically_normalized = Self::normalize(raw);
        if Self::is_root(&lexically_normalized) {
            return None;
        }
        let candidate = Self::to_path_buf(&lexically_normalized);
        if let Some(p) = platform {
            if p.identity(&candidate).is_ok() {
                let resolved = p.resolve_symlinks(&candidate);
                let norm = Self::normalize_path(&resolved);
                return if Self::is_root(&norm) { None } else { Some(norm) };
            }
        } else if candidate.exists() {
            let resolved = Self::resolve_symlinks_fallback(&candidate);
            let norm = Self::normalize_path(&resolved);
            return if Self::is_root(&norm) { None } else { Some(norm) };
        }
        Some(lexically_normalized)
    }

    /// Resolves symlinks on existing ancestor directories while strictly preserving the leaf node
    /// (never follows a leaf symlink).
    pub fn resolve_existing_ancestors(
        path: &Path,
        platform: Option<&dyn PlatformAdapter>,
    ) -> PathBuf {
        let normalized = Self::normalize_path(path);
        let standardized = Self::to_path_buf(&normalized);
        let Some(parent_str) = Self::parent(&normalized) else {
            return standardized;
        };
        let leaf = Self::last_path_component(&normalized);
        if leaf.is_empty() || parent_str == normalized {
            return standardized;
        }

        let mut existing = parent_str;
        let mut trailing = vec![leaf];

        while !Self::is_root(&existing) {
            let candidate = Self::to_path_buf(&existing);
            let exists = match platform {
                Some(p) => p.identity(&candidate).is_ok(),
                None => candidate.exists(),
            };
            if exists {
                break;
            }
            let Some(ancestor) = Self::parent(&existing) else {
                return standardized;
            };
            if ancestor == existing {
                return standardized;
            }
            trailing.push(Self::last_path_component(&existing));
            existing = ancestor;
        }

        let existing_path = Self::to_path_buf(&existing);
        let mut base = match platform {
            Some(p) => p.resolve_symlinks(&existing_path),
            None => Self::resolve_symlinks_fallback(&existing_path),
        };
        for comp in trailing.into_iter().rev() {
            base.push(comp);
        }
        base
    }

    /// Mirrors Apple Foundation's `URL.standardizedFileURL` on macOS, stripping `/private`
    /// from `/private/var`, `/private/tmp`, and `/private/etc` after symlink resolution.
    #[cfg(target_os = "macos")]
    pub fn standardize_macos_path(path: PathBuf) -> PathBuf {
        let Some(raw) = path.to_str() else {
            return path;
        };
        for prefix in ["/private/var", "/private/tmp", "/private/etc"] {
            if raw == prefix || raw.starts_with(&format!("{prefix}/")) {
                return PathBuf::from(&raw["/private".len()..]);
            }
        }
        path
    }

    /// Component-by-component symlink expansion fallback (max 40 hops to prevent loops).
    /// On Windows, avoids `std::fs::canonicalize` (`GetFinalPathNameByHandleW`) so 8.3 short
    /// path components (e.g. `RUNNER~1`) are preserved unless they are actual symlinks,
    /// matching Swift's `PlatformPath.resolveSymlinksFallback` on Windows 1:1.
    pub fn resolve_symlinks_fallback(path: &Path) -> PathBuf {
        #[cfg(not(windows))]
        if let Ok(canon) = std::fs::canonicalize(path) {
            let out = Self::to_path_buf(&Self::normalize_path(&canon));
            #[cfg(target_os = "macos")]
            {
                return Self::standardize_macos_path(out);
            }
            #[cfg(not(target_os = "macos"))]
            {
                return out;
            }
        }
        let mut current = Self::normalize_path(path);
        let mut hops = 0;
        while hops < 40 {
            let mut expanded = false;
            let (root, components) = Self::split_root_and_components(&current);
            let mut prefix = root;
            for (idx, component) in components.iter().enumerate() {
                let next_path = if prefix.ends_with('/') {
                    format!("{prefix}{component}")
                } else if prefix.is_empty() {
                    component.clone()
                } else {
                    format!("{prefix}/{component}")
                };
                if let Ok(target) = std::fs::read_link(Self::to_path_buf(&next_path)) {
                    let target_str = Self::file_system_path(&target);
                    let resolved_target = if Self::is_absolute(&target_str) {
                        Self::normalize(&target_str)
                    } else {
                        let base = if prefix.is_empty() { "." } else { &prefix };
                        let joined = if base.ends_with('/') {
                            format!("{base}{target_str}")
                        } else {
                            format!("{base}/{target_str}")
                        };
                        Self::normalize(&joined)
                    };
                    let rest = &components[idx + 1..];
                    current = if rest.is_empty() {
                        resolved_target
                    } else {
                        let tail = rest.join("/");
                        let joined = if resolved_target.ends_with('/') {
                            format!("{resolved_target}{tail}")
                        } else {
                            format!("{resolved_target}/{tail}")
                        };
                        Self::normalize(&joined)
                    };
                    hops += 1;
                    expanded = true;
                    break;
                }
                prefix = next_path;
            }
            if !expanded {
                break;
            }
        }
        Self::to_path_buf(&current)
    }

    fn split_root_and_components(normalized: &str) -> (String, Vec<String>) {
        if Self::has_windows_drive_prefix(normalized) {
            let root = normalized[..3.min(normalized.len())].to_string();
            let tail = normalized[3.min(normalized.len())..]
                .split('/')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            return (root, tail);
        }
        if let Some(rest) = normalized.strip_prefix("//") {
            let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
            if parts.len() >= 2 {
                return (
                    format!("//{}/{}", parts[0], parts[1]),
                    parts[2..].iter().map(|s| (*s).to_string()).collect(),
                );
            }
            return (normalized.to_string(), Vec::new());
        }
        if let Some(rest) = normalized.strip_prefix('/') {
            let tail = rest
                .split('/')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            return ("/".to_string(), tail);
        }
        (
            String::new(),
            normalized
                .split('/')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect(),
        )
    }

    /// Returns true if `s` starts with a Windows drive prefix (`C:/...`, `C:\...`, or `C:`).
    pub fn has_windows_drive_prefix(s: &str) -> bool {
        let bytes = s.as_bytes();
        if bytes.len() < 2 {
            return false;
        }
        if !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
            return false;
        }
        if bytes.len() == 2 {
            return true;
        }
        bytes[2] == b'/' || bytes[2] == b'\\'
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_posix_windows_unc_and_long_paths() {
        assert_eq!(PlatformPath::normalize("/a/b/../c/./"), "/a/c");
        assert_eq!(PlatformPath::normalize("/"), "/");
        assert_eq!(PlatformPath::normalize(r"c:\Users\Alice\..\Bob\"), "C:/Users/Bob");
        assert_eq!(PlatformPath::normalize(r"\\?\C:\Users\Alice\file.txt"), "C:/Users/Alice/file.txt");
        assert_eq!(PlatformPath::normalize(r"\\?\UNC\server\share\dir\a"), "//server/share/dir/a");
        assert_eq!(PlatformPath::normalize("/d:/work/repo/"), "D:/work/repo");
        assert_eq!(PlatformPath::normalize(r"\\server\share\"), "//server/share");
        assert_eq!(PlatformPath::normalize("a/b/../c"), "a/c");
        assert_eq!(PlatformPath::normalize("."), ".");
    }

    #[test]
    fn root_parent_and_ancestors_match_swift_semantics() {
        assert!(PlatformPath::is_root("/"));
        assert!(PlatformPath::is_root("C:/"));
        assert!(PlatformPath::is_root("//server/share"));
        assert!(!PlatformPath::is_root("/Users"));
        assert!(!PlatformPath::is_root("C:/Users"));
        assert!(!PlatformPath::is_root("//server/share/sub"));

        assert_eq!(PlatformPath::parent("/"), None);
        assert_eq!(PlatformPath::parent("/Users"), Some("/".to_string()));
        assert_eq!(PlatformPath::parent("/Users/alice"), Some("/Users".to_string()));
        assert_eq!(PlatformPath::parent("C:/Users"), Some("C:/".to_string()));
        assert_eq!(PlatformPath::parent("C:/Users/alice"), Some("C:/Users".to_string()));
        assert_eq!(PlatformPath::parent("//server/share/a/b"), Some("//server/share/a".to_string()));

        let mut ancestors = Vec::new();
        PlatformPath::for_each_ancestor("/a/b/c", |p| ancestors.push(p.to_string()));
        assert_eq!(ancestors, vec!["/a/b", "/a"]);
    }

    #[test]
    fn equal_or_descendant_respects_segment_boundaries_and_case() {
        assert!(PlatformPath::is_equal_or_descendant("/a/b/c", "/a/b", false));
        assert!(PlatformPath::is_equal_or_descendant("/a/b", "/a/b", false));
        assert!(!PlatformPath::is_equal_or_descendant("/a/b2", "/a/b", false));
        assert!(PlatformPath::is_equal_or_descendant(r"c:\Users\Test\File", r"C:\users\test", true));
        assert!(!PlatformPath::is_equal_or_descendant("/Users/Test", "/users/test", false));
    }

    #[test]
    fn path_component_and_extension_helpers_match_nsstring_semantics() {
        assert_eq!(PlatformPath::last_path_component("/a/b/file.tar.gz"), "file.tar.gz");
        assert_eq!(PlatformPath::path_extension("file.tar.gz"), "gz");
        assert_eq!(PlatformPath::deleting_path_extension("file.tar.gz"), "file.tar");
        assert_eq!(PlatformPath::path_extension(".env"), "");
        assert_eq!(PlatformPath::deleting_path_extension(".env"), ".env");
        assert_eq!(PlatformPath::path_extension("trailing."), "");

        // Regression tests for non-ASCII Windows prefixes & trailing slash / dot-dir inputs (#4, #20)
        assert_eq!(
            PlatformPath::normalize(r"\\?\C:\用户\文档\file.txt"),
            "C:/用户/文档/file.txt"
        );
        assert_eq!(
            PlatformPath::normalize(r"\\?\用户\file.txt"),
            "用户/file.txt"
        );
        assert_eq!(
            PlatformPath::normalize(r"\\?\UNC\server\share\文档\a.txt"),
            "//server/share/文档/a.txt"
        );
        assert_eq!(PlatformPath::deleting_path_extension("a.中/."), "a.中/.");
        assert_eq!(PlatformPath::deleting_path_extension("a.txt/"), "a");
        assert_eq!(PlatformPath::deleting_path_extension("/tmp/dir/a.txt///"), "/tmp/dir/a");
    }
}
