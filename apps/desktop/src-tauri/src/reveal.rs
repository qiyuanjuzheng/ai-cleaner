use std::path::Path;
use std::process::Command;

use serde_json::json;

use crate::HostError;

fn resolve_reveal_target(path: &Path) -> Result<&Path, HostError> {
    if path.symlink_metadata().is_ok() {
        Ok(path)
    } else if let Some(parent) = path.parent() {
        if parent.symlink_metadata().is_ok() {
            Ok(parent)
        } else {
            Err(HostError::with_params(
                "host.reveal.pathMissing",
                json!({ "path": path.display().to_string() }),
                format!("路径不存在：{}", path.display()),
            ))
        }
    } else {
        Err(HostError::with_params(
            "host.reveal.pathMissing",
            json!({ "path": path.display().to_string() }),
            format!("路径不存在：{}", path.display()),
        ))
    }
}

/// Reveals a Core-verified path in the native file manager (Finder / Explorer / Linux FM).
/// Never invoked with raw user input — callers must first resolve paths via `aicleaner-core`.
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
        let arg = format!("/select,{}", target.display());
        Command::new("explorer.exe")
            .arg(arg)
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
}
