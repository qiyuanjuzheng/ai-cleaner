use std::ffi::OsStr;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use serde_json::{json, Value};

use crate::HostError;

use super::fs_store::{
    is_symlink_or_reparse, lock_plugin_mutations, now_rfc3339_utc, read_bounded_regular_file,
    remove_path_safely, StagingDir,
};
use super::models::{
    FetchError, PackManifestHeader, PluginInstallResult, PluginStateRecord,
};
use super::verify::{
    is_valid_png, is_valid_sha256_hex, max_bytes_for_file, sha256_hex, validate_plugin_id,
};
use super::{PluginManager, ALLOWED_PACK_FILES, MAX_ASSET_BYTES, MAX_MANIFEST_BYTES};

impl PluginManager {
    pub async fn install_from_registry(
        &self,
        plugin_id: &str,
    ) -> Result<PluginInstallResult, HostError> {
        validate_plugin_id(plugin_id)?;

        let (mut registry, from_cache, _) = self.fetch_registry_core(false).await?;
        if !registry.plugins.iter().any(|p| p.id == plugin_id) && from_cache {
            if let Ok((refreshed, _, _)) = self.fetch_registry_core(true).await {
                registry = refreshed;
            }
        }

        let entry = registry
            .plugins
            .iter()
            .find(|p| p.id == plugin_id)
            .cloned()
            .ok_or_else(|| {
                HostError::with_params(
                    "host.plugins.notFoundInRegistry",
                    json!({ "id": plugin_id }),
                    format!("插件市场中未找到插件：{plugin_id}"),
                )
            })?;

        if !entry.files.contains_key("manifest.json") {
            return Err(HostError::with_params(
                "host.plugins.invalidManifest",
                json!({ "id": plugin_id }),
                "插件市场条目缺少 manifest.json",
            ));
        }

        // Pre-validate all listed filenames, declared byte limits, and digest format.
        for (rel_path, digest) in &entry.files {
            let max_bytes = max_bytes_for_file(rel_path).ok_or_else(|| {
                HostError::with_params(
                    "host.plugins.disallowedFile",
                    json!({ "file": rel_path }),
                    format!("插件包含不在白名单中的文件：{rel_path}"),
                )
            })?;
            if digest.bytes > max_bytes as u64 {
                return Err(HostError::with_params(
                    "host.plugins.fileTooLarge",
                    json!({ "file": rel_path, "maxBytes": max_bytes }),
                    format!("插件文件 {rel_path} 超过大小上限（最大 {max_bytes} 字节）"),
                ));
            }
            if digest.bytes == 0 || !is_valid_sha256_hex(&digest.sha256) {
                return Err(HostError::with_params(
                    "host.plugins.checksumMismatch",
                    json!({ "file": rel_path }),
                    format!("插件文件 {rel_path} 摘要声明无效"),
                ));
            }
        }

        let staging = StagingDir::create(&self.plugins_root, plugin_id)?;
        let mut manifest_sha256: Option<String> = None;
        let mut manifest_version: Option<String> = None;

        for (rel_path, digest) in &entry.files {
            let max_bytes = max_bytes_for_file(rel_path).expect("pre-validated file");
            let file_url = format!("{}{}/{}", registry.base_url, plugin_id, rel_path);
            let bytes = self
                .fetch_bytes_bounded(&file_url, max_bytes)
                .await
                .map_err(|e| match e {
                    FetchError::TooLarge { max_bytes } => HostError::with_params(
                        "host.plugins.fileTooLarge",
                        json!({ "file": rel_path, "maxBytes": max_bytes }),
                        format!("下载文件 {rel_path} 超过大小上限（最大 {max_bytes} 字节）"),
                    ),
                    FetchError::Transport(detail) => HostError::with_params(
                        "host.plugins.downloadFailed",
                        json!({ "file": rel_path, "detail": detail }),
                        format!("下载插件文件 {rel_path} 失败：{detail}"),
                    ),
                })?;

            let actual_sha256 = sha256_hex(&bytes);
            if bytes.len() as u64 != digest.bytes || actual_sha256 != digest.sha256 {
                return Err(HostError::with_params(
                    "host.plugins.checksumMismatch",
                    json!({
                        "file": rel_path,
                        "expected": digest.sha256,
                        "actual": actual_sha256
                    }),
                    format!("插件文件 {rel_path} SHA-256 校验失败"),
                ));
            }

            if rel_path.ends_with(".png") && !is_valid_png(&bytes) {
                return Err(HostError::with_params(
                    "host.plugins.invalidPng",
                    json!({ "file": rel_path }),
                    format!("插件图标 {rel_path} 不是有效的 PNG 文件"),
                ));
            }

            if rel_path == "manifest.json" {
                let header: PackManifestHeader =
                    serde_json::from_slice(&bytes).map_err(|e| {
                        HostError::with_params(
                            "host.plugins.invalidManifest",
                            json!({ "detail": e.to_string() }),
                            format!("解析 manifest.json 失败：{e}"),
                        )
                    })?;
                if header.id != plugin_id {
                    return Err(HostError::with_params(
                        "host.plugins.manifestIdMismatch",
                        json!({ "expected": plugin_id, "actual": header.id }),
                        format!(
                            "manifest.json 中的插件 ID（{}）与目标（{plugin_id}）不一致",
                            header.id
                        ),
                    ));
                }
                if header.version.trim().is_empty() {
                    return Err(HostError::with_params(
                        "host.plugins.invalidManifest",
                        json!({ "detail": "missing version" }),
                        "manifest.json 缺少有效的版本号",
                    ));
                }
                manifest_sha256 = Some(actual_sha256);
                manifest_version = Some(header.version);
            } else if rel_path.ends_with(".json") {
                serde_json::from_slice::<Value>(&bytes).map_err(|e| {
                    HostError::with_params(
                        "host.plugins.invalidJson",
                        json!({ "file": rel_path, "detail": e.to_string() }),
                        format!("插件翻译文件 {rel_path} JSON 格式无效：{e}"),
                    )
                })?;
            }

            staging.write_whitelisted(rel_path, &bytes)?;
        }

        let manifest_sha256 = manifest_sha256.ok_or_else(|| {
            HostError::new("host.plugins.invalidManifest", "缺少 manifest.json")
        })?;
        let version = manifest_version.unwrap_or(entry.version);

        let plugins_root = self.plugins_root.clone();
        let plugin_id_owned = plugin_id.to_string();
        let manifest_sha_owned = manifest_sha256.clone();
        tokio::task::spawn_blocking(move || -> Result<(), HostError> {
            let manager = PluginManager::for_local_storage(plugins_root);
            let mut staging = staging;
            let _guard = lock_plugin_mutations();
            let _file_lock = manager.lock_state_file()?;
            let mut state = manager.load_state_lenient()?;
            manager.replace_installed_dir_atomic(&plugin_id_owned, &mut staging)?;

            let enabled = state
                .plugins
                .get(&plugin_id_owned)
                .map(|existing| existing.enabled)
                .unwrap_or(true);
            state.plugins.insert(
                plugin_id_owned,
                PluginStateRecord {
                    enabled,
                    trust_tier: "officialRegistry".to_string(),
                    manifest_sha256: Some(manifest_sha_owned),
                    installed_at: Some(now_rfc3339_utc()),
                },
            );
            manager.save_state_atomic(&state)?;
            Ok(())
        })
        .await
        .map_err(|e| {
            HostError::with_params(
                "host.plugins.installFailed",
                json!({ "detail": e.to_string() }),
                format!("插件安装任务异常中止：{e}"),
            )
        })??;

        Ok(PluginInstallResult {
            id: plugin_id.to_string(),
            version,
            trust_tier: "officialRegistry".to_string(),
            manifest_sha256,
        })
    }

    pub fn import_local(&self, source_path: &Path) -> Result<PluginInstallResult, HostError> {
        if source_path.as_os_str().is_empty() {
            return Err(HostError::new(
                "host.plugins.invalidSourcePath",
                "导入路径不能为空",
            ));
        }

        let src_meta = fs::symlink_metadata(source_path).map_err(|e| {
            if e.kind() == ErrorKind::NotFound {
                HostError::with_params(
                    "host.plugins.sourceNotFound",
                    json!({ "path": source_path.to_string_lossy() }),
                    format!("导入路径不存在：{}", source_path.display()),
                )
            } else {
                HostError::with_params(
                    "host.plugins.ioError",
                    json!({ "detail": e.to_string() }),
                    format!("无法访问导入路径：{e}"),
                )
            }
        })?;

        if is_symlink_or_reparse(&src_meta) {
            return Err(HostError::with_params(
                "host.plugins.symlinkRejected",
                json!({ "path": source_path.to_string_lossy() }),
                "不允许导入符号链接路径",
            ));
        }

        let (source_dir_opt, manifest_path) = if src_meta.is_dir() {
            (Some(source_path), source_path.join("manifest.json"))
        } else if src_meta.is_file() {
            if source_path.file_name() != Some(OsStr::new("manifest.json")) {
                return Err(HostError::with_params(
                    "host.plugins.invalidManifest",
                    json!({ "path": source_path.to_string_lossy() }),
                    "单文件导入仅支持 manifest.json",
                ));
            }
            (None, source_path.to_path_buf())
        } else {
            return Err(HostError::with_params(
                "host.plugins.invalidSourcePath",
                json!({ "path": source_path.to_string_lossy() }),
                "导入路径必须是插件目录或 manifest.json 文件",
            ));
        };

        let manifest_bytes = read_bounded_regular_file(&manifest_path, MAX_MANIFEST_BYTES)?;
        let header: PackManifestHeader =
            serde_json::from_slice(&manifest_bytes).map_err(|e| {
                HostError::with_params(
                    "host.plugins.invalidManifest",
                    json!({ "detail": e.to_string() }),
                    format!("解析 manifest.json 失败：{e}"),
                )
            })?;
        validate_plugin_id(&header.id)?;
        if header.version.trim().is_empty() {
            return Err(HostError::with_params(
                "host.plugins.invalidManifest",
                json!({ "detail": "missing version" }),
                "manifest.json 缺少有效的版本号",
            ));
        }

        let manifest_sha256 = sha256_hex(&manifest_bytes);
        let mut staging = StagingDir::create(&self.plugins_root, &header.id)?;
        staging.write_whitelisted("manifest.json", &manifest_bytes)?;

        if let Some(source_dir) = source_dir_opt {
            let i18n_dir = source_dir.join("i18n");
            let i18n_is_dir = match fs::symlink_metadata(&i18n_dir) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err(HostError::with_params(
                            "host.plugins.symlinkRejected",
                            json!({ "path": i18n_dir.to_string_lossy() }),
                            "不允许导入包含符号链接的 i18n 目录",
                        ));
                    }
                    meta.is_dir()
                }
                Err(e) if e.kind() == ErrorKind::NotFound => false,
                Err(e) => {
                    return Err(HostError::with_params(
                        "host.plugins.ioError",
                        json!({ "detail": e.to_string() }),
                        format!("无法检查 i18n 目录：{e}"),
                    ));
                }
            };

            for &rel_path in ALLOWED_PACK_FILES {
                if rel_path == "manifest.json" {
                    continue;
                }
                if rel_path.starts_with("i18n/") && !i18n_is_dir {
                    continue;
                }
                let mut candidate = source_dir.to_path_buf();
                for segment in rel_path.split('/') {
                    candidate.push(segment);
                }

                match fs::symlink_metadata(&candidate) {
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(e) => {
                        return Err(HostError::with_params(
                            "host.plugins.ioError",
                            json!({ "detail": e.to_string() }),
                            format!("无法读取插件资源 {rel_path}：{e}"),
                        ));
                    }
                    Ok(meta) => {
                        if is_symlink_or_reparse(&meta) {
                            return Err(HostError::with_params(
                                "host.plugins.symlinkRejected",
                                json!({ "path": candidate.to_string_lossy() }),
                                format!("不允许导入符号链接文件：{rel_path}"),
                            ));
                        }
                        if !meta.is_file() {
                            return Err(HostError::with_params(
                                "host.plugins.invalidSourcePath",
                                json!({ "path": candidate.to_string_lossy() }),
                                format!("插件资源不是常规文件：{rel_path}"),
                            ));
                        }
                    }
                }

                let bytes = read_bounded_regular_file(&candidate, MAX_ASSET_BYTES)?;
                if rel_path.ends_with(".png") && !is_valid_png(&bytes) {
                    return Err(HostError::with_params(
                        "host.plugins.invalidPng",
                        json!({ "file": rel_path }),
                        format!("插件图标 {rel_path} 不是有效的 PNG 文件"),
                    ));
                }
                if rel_path.ends_with(".json") {
                    serde_json::from_slice::<Value>(&bytes).map_err(|e| {
                        HostError::with_params(
                            "host.plugins.invalidJson",
                            json!({ "file": rel_path, "detail": e.to_string() }),
                            format!("插件翻译文件 {rel_path} JSON 格式无效：{e}"),
                        )
                    })?;
                }
                staging.write_whitelisted(rel_path, &bytes)?;
            }
        }

        {
            let _guard = lock_plugin_mutations();
            let _file_lock = self.lock_state_file()?;
            let mut state = self.load_state_lenient()?;
            self.replace_installed_dir_atomic(&header.id, &mut staging)?;

            state.plugins.insert(
                header.id.clone(),
                PluginStateRecord {
                    enabled: true,
                    trust_tier: "localUnverified".to_string(),
                    manifest_sha256: Some(manifest_sha256.clone()),
                    installed_at: Some(now_rfc3339_utc()),
                },
            );
            self.save_state_atomic(&state)?;
        }

        Ok(PluginInstallResult {
            id: header.id,
            version: header.version,
            trust_tier: "localUnverified".to_string(),
            manifest_sha256,
        })
    }

    pub fn remove(&self, plugin_id: &str) -> Result<(), HostError> {
        validate_plugin_id(plugin_id)?;

        let _guard = lock_plugin_mutations();
        let _file_lock = self.lock_state_file()?;
        let mut state = self.load_state_lenient()?;
        let target_dir = self.installed_root().join(plugin_id);
        remove_path_safely(&target_dir)?;

        if state.plugins.remove(plugin_id).is_some() {
            self.save_state_atomic(&state)?;
        }
        Ok(())
    }
}
