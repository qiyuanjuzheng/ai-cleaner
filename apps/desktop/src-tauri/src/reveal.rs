use std::path::Path;
use std::process::Command;

use serde_json::json;

use crate::HostError;

fn resolve_reveal_target(path: &Path) -> Result<&Path, HostError> {
    if path.symlink_metadata().is_ok() {
        return Ok(path);
    }
    if let Some(parent) = path.parent() {
        if parent.symlink_metadata().is_ok() {
            return Ok(parent);
        }
    }
    Err(HostError::with_params(
        "host.reveal.pathMissing",
        json!({ "path": path.display().to_string() }),
        format!("路径不存在：{}", path.display()),
    ))
}

/// Formats a Windows path for `explorer.exe`:
/// - Strips verbatim `\\?\UNC\` (to `\\server\share`) and `\\?\` (to `C:\...`) prefixes.
/// - Converts forward slashes (`/`) from Core normalized paths to native backslashes (`\`).
/// - Trims redundant trailing backslashes except for drive roots (`C:\`).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn normalize_windows_explorer_path(raw: &str) -> String {
    let stripped = if let Some(rest) = raw
        .strip_prefix(r"\\?\UNC\")
        .or_else(|| raw.strip_prefix("//?/UNC/"))
    {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw
        .strip_prefix(r"\\?\")
        .or_else(|| raw.strip_prefix("//?/"))
    {
        rest.to_string()
    } else {
        raw.to_string()
    };

    let mut native = stripped.replace('/', "\\");
    let is_drive_root = native.len() == 3
        && native.as_bytes()[0].is_ascii_alphabetic()
        && native.as_bytes()[1] == b':'
        && native.as_bytes()[2] == b'\\';
    if !is_drive_root {
        while native.len() > 3 && native.ends_with('\\') {
            native.pop();
        }
    }
    native
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn is_windows_drive_root(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        || (bytes.len() == 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'\\')
}

/// Builds the raw command-line argument string for `explorer.exe`.
/// Using `CommandExt::raw_arg` avoids Rust's CRT quoting turning `/select,C:\a b\c`
/// into `"/select,C:\a b\c"`, which `explorer.exe` fails to parse.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn format_windows_explorer_raw_arg(path: &Path) -> Result<String, HostError> {
    let normalized = normalize_windows_explorer_path(&path.to_string_lossy());
    if normalized.is_empty() || normalized.contains('"') || normalized.contains('\0') {
        return Err(HostError::with_params(
            "host.reveal.openExplorerFailed",
            json!({ "detail": "invalid Windows path for Explorer" }),
            "无法在文件资源管理器中打开：无效的 Windows 路径",
        ));
    }
    if is_windows_drive_root(&normalized) {
        let root = if normalized.len() == 2 {
            format!("{normalized}\\")
        } else {
            normalized
        };
        Ok(format!("\"{root}\""))
    } else {
        Ok(format!("/select,\"{normalized}\""))
    }
}

/// Reveals a Core-verified path in the native file manager (Finder / Explorer / Linux FM).
/// Never invoked with raw user input — callers must first resolve paths via `aicleaner-core`
/// (workspace paths carried by Core DTOs, e.g. project groups, are equally Core-sourced).
pub fn reveal_in_file_manager(path: &Path) -> Result<(), HostError> {
    let target = resolve_reveal_target(path)?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(target)
            .spawn()
            .map_err(|e| {
                HostError::with_params(
                    "host.reveal.openFinderFailed",
                    json!({ "detail": e.to_string() }),
                    format!("无法在 Finder 中打开：{e}"),
                )
            })?;
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        let raw_arg = format_windows_explorer_raw_arg(target)?;
        Command::new("explorer.exe")
            .raw_arg(raw_arg)
            .spawn()
            .map_err(|e| {
                HostError::with_params(
                    "host.reveal.openExplorerFailed",
                    json!({ "detail": e.to_string() }),
                    format!("无法在文件资源管理器中打开：{e}"),
                )
            })?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir_to_open = if target
            .symlink_metadata()
            .map(|m| m.file_type().is_dir())
            .unwrap_or(false)
        {
            target
        } else {
            target.parent().unwrap_or(target)
        };
        Command::new("xdg-open")
            .arg(dir_to_open)
            .spawn()
            .map_err(|e| {
                HostError::with_params(
                    "host.reveal.openFileManagerFailed",
                    json!({ "detail": e.to_string() }),
                    format!("无法在文件管理器中打开：{e}"),
                )
            })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn resolves_dangling_symlink_to_itself_not_parent() {
        use std::os::unix::fs::symlink;

        let dir = std::env::temp_dir().join(format!(
            "aicleaner-reveal-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let dangling = dir.join("broken-skill");
        symlink(dir.join("does-not-exist"), &dangling).unwrap();

        assert!(
            !dangling.exists(),
            "sanity check: Path::exists() follows symlinks and returns false for dangling links"
        );
        let resolved = resolve_reveal_target(&dangling).expect("dangling symlink must resolve");
        assert_eq!(resolved, dangling.as_path());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalizes_windows_paths_and_quotes_explorer_select_arg() {
        assert_eq!(
            format_windows_explorer_raw_arg(Path::new("C:/Users/Alice Smith/AppData/Local/test,1"))
                .unwrap(),
            r#"/select,"C:\Users\Alice Smith\AppData\Local\test,1""#
        );
        assert_eq!(
            format_windows_explorer_raw_arg(Path::new(r"\\?\C:\Users\Alice\proj\")).unwrap(),
            r#"/select,"C:\Users\Alice\proj""#
        );
        assert_eq!(
            format_windows_explorer_raw_arg(Path::new(r"\\?\UNC\server\share\dir")).unwrap(),
            r#"/select,"\\server\share\dir""#
        );
        assert_eq!(
            format_windows_explorer_raw_arg(Path::new(r"C:\")).unwrap(),
            r#""C:\""#
        );
        assert!(format_windows_explorer_raw_arg(Path::new(r#"C:\bad"path"#)).is_err());
    }
}
