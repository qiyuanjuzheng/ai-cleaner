use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::time::SystemTime;

use serde_json::json;

use crate::HostError;

use super::fs_store::{
    is_symlink_or_reparse, now_rfc3339_utc, read_bounded_regular_file, write_file_atomic,
};
use super::models::{
    FetchError, FileDigest, PluginRegistry, RegistryCacheFile, RegistryFetchResponse,
    RegistryPluginIcons,
};
use super::verify::{
    assign_icon_slot, extract_url_directory_prefix, is_valid_png, is_valid_sha256_hex,
    png_to_data_url, sha256_hex, url_matches_trusted_prefix, validate_base_url,
    validate_plugin_id, validate_url_scheme, verify_registry_signature,
};
use super::{
    PluginManager, HTTP_TIMEOUT, ICON_HYDRATION_BUDGET, ICON_HYDRATION_CONCURRENCY,
    MAX_ASSET_BYTES, MAX_REGISTRY_BYTES, MAX_SIGNATURE_BYTES, REGISTRY_CACHE_TTL,
};

pub(super) async fn download_bytes_bounded(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, FetchError> {
    let mut response = client
        .get(url)
        .header("User-Agent", "ai-cleaner-desktop")
        .send()
        .await
        .map_err(|e| FetchError::Transport(e.to_string()))?;

    if !response.status().is_success() {
        return Err(FetchError::Transport(format!(
            "HTTP 状态码 {}",
            response.status()
        )));
    }

    if let Some(content_len) = response.content_length() {
        if content_len > max_bytes as u64 {
            return Err(FetchError::TooLarge { max_bytes });
        }
    }

    let mut buf = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| FetchError::Transport(e.to_string()))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(FetchError::TooLarge { max_bytes });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

impl PluginManager {
    pub(super) fn build_http_client(&self) -> Result<reqwest::Client, FetchError> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let allow_loopback = self.allow_loopback_http;
        let expected_prefix = extract_url_directory_prefix(&self.registry_url);
        let policy = reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("too many redirects");
            }
            let target = attempt.url().as_str();
            if !validate_url_scheme(target, allow_loopback) {
                return attempt.error("redirect to disallowed URL scheme");
            }
            if let Some(ref prefix) = expected_prefix {
                if !url_matches_trusted_prefix(target, prefix) {
                    return attempt.error("redirect outside trusted registry prefix");
                }
            }
            attempt.follow()
        });
        let mut builder = reqwest::Client::builder()
            .timeout(HTTP_TIMEOUT)
            .redirect(policy);
        if self.allow_loopback_http {
            builder = builder.no_proxy();
        }
        builder
            .build()
            .map_err(|e| FetchError::Transport(format!("创建 HTTP 客户端失败：{e}")))
    }

    pub(super) async fn fetch_bytes_bounded(&self, url: &str, max_bytes: usize) -> Result<Vec<u8>, FetchError> {
        self.fetch_bytes_with_client(None, url, max_bytes).await
    }

    pub(super) async fn fetch_bytes_with_client(
        &self,
        shared_client: Option<&reqwest::Client>,
        url: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, FetchError> {
        if !validate_url_scheme(url, self.allow_loopback_http) {
            return Err(FetchError::Transport(format!("不允许的请求协议：{url}")));
        }

        #[cfg(test)]
        if let Some(ref mock) = self.mock_responder {
            let bytes = mock(url).map_err(FetchError::Transport)?;
            if bytes.len() > max_bytes {
                return Err(FetchError::TooLarge { max_bytes });
            }
            return Ok(bytes);
        }

        let owned_client;
        let client = match shared_client {
            Some(c) => c,
            None => {
                owned_client = self.build_http_client()?;
                &owned_client
            }
        };
        download_bytes_bounded(client, url, max_bytes).await
    }

    pub(super) fn is_valid_icon_digest(digest: &FileDigest) -> bool {
        digest.bytes > 0
            && digest.bytes <= MAX_ASSET_BYTES as u64
            && is_valid_sha256_hex(&digest.sha256)
    }

    pub(super) fn matches_png_digest(bytes: &[u8], digest: &FileDigest) -> bool {
        bytes.len() as u64 == digest.bytes
            && sha256_hex(bytes) == digest.sha256
            && is_valid_png(bytes)
    }

    pub(super) fn load_cached_icon_png(&self, digest: &FileDigest) -> Option<Vec<u8>> {
        if !Self::is_valid_icon_digest(digest) {
            return None;
        }
        let path = self.icon_cache_dir().join(format!("{}.png", digest.sha256));
        let bytes = read_bounded_regular_file(&path, MAX_ASSET_BYTES).ok()?;
        if !Self::matches_png_digest(&bytes, digest) {
            return None;
        }
        Some(bytes)
    }

    pub(super) async fn resolve_registry_icon(
        &self,
        shared_client: Option<&reqwest::Client>,
        base_url: &str,
        plugin_id: &str,
        rel_path: &str,
        digest: &FileDigest,
        allow_network: bool,
    ) -> Option<String> {
        if validate_plugin_id(plugin_id).is_err() || !Self::is_valid_icon_digest(digest) {
            return None;
        }

        if let Some(cached) = self.load_cached_icon_png(digest) {
            return Some(png_to_data_url(&cached));
        }

        if !allow_network {
            return None;
        }

        let file_url = format!("{base_url}{plugin_id}/{rel_path}");
        let bytes = self
            .fetch_bytes_with_client(shared_client, &file_url, MAX_ASSET_BYTES)
            .await
            .ok()?;

        if !Self::matches_png_digest(&bytes, digest) {
            return None;
        }

        let cache_path = self.icon_cache_dir().join(format!("{}.png", digest.sha256));
        let _ = write_file_atomic(&cache_path, &bytes);
        Some(png_to_data_url(&bytes))
    }

    pub(super) fn prune_unused_icon_cache(&self, active_hashes: &std::collections::BTreeSet<String>) {
        let dir = self.icon_cache_dir();
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            return;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            return;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(entry_meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_symlink_or_reparse(&entry_meta) || !entry_meta.is_file() {
                continue;
            }
            let keep = path
                .file_name()
                .and_then(OsStr::to_str)
                .and_then(|name| name.strip_suffix(".png"))
                .map(|stem| active_hashes.contains(stem))
                .unwrap_or(false);
            if !keep {
                let _ = fs::remove_file(&path);
            }
        }
    }

    pub(super) async fn hydrate_registry_icons(
        &self,
        registry: &PluginRegistry,
        allow_network: bool,
    ) -> BTreeMap<String, RegistryPluginIcons> {
        let mut active_hashes = std::collections::BTreeSet::new();
        let mut icons_by_id: BTreeMap<String, RegistryPluginIcons> = BTreeMap::new();

        #[cfg(test)]
        let use_mock_responder = self.mock_responder.is_some();
        #[cfg(not(test))]
        let use_mock_responder = false;

        if use_mock_responder || !allow_network {
            for entry in &registry.plugins {
                let mut icons = RegistryPluginIcons::default();
                for rel_path in ["logo.png", "logo-light.png", "logo-dark.png"] {
                    let Some(digest) = entry.files.get(rel_path) else {
                        continue;
                    };
                    if is_valid_sha256_hex(&digest.sha256) {
                        active_hashes.insert(digest.sha256.clone());
                    }
                    let data_url = self
                        .resolve_registry_icon(
                            None,
                            &registry.base_url,
                            &entry.id,
                            rel_path,
                            digest,
                            allow_network,
                        )
                        .await;
                    assign_icon_slot(&mut icons, rel_path, data_url);
                }
                if !icons.is_empty() {
                    icons_by_id.insert(entry.id.clone(), icons);
                }
            }
            if allow_network {
                self.prune_unused_icon_cache(&active_hashes);
            }
            return icons_by_id;
        }

        let shared_client = self.build_http_client().ok();
        let mut pending_downloads: Vec<(String, &'static str, FileDigest)> = Vec::new();

        for entry in &registry.plugins {
            let mut icons = RegistryPluginIcons::default();
            for rel_path in ["logo.png", "logo-light.png", "logo-dark.png"] {
                let Some(digest) = entry.files.get(rel_path) else {
                    continue;
                };
                if is_valid_sha256_hex(&digest.sha256) {
                    active_hashes.insert(digest.sha256.clone());
                }
                if validate_plugin_id(&entry.id).is_err() || !Self::is_valid_icon_digest(digest) {
                    continue;
                }
                if let Some(cached) = self.load_cached_icon_png(digest) {
                    assign_icon_slot(&mut icons, rel_path, Some(png_to_data_url(&cached)));
                } else {
                    pending_downloads.push((entry.id.clone(), rel_path, digest.clone()));
                }
            }
            if !icons.is_empty() {
                icons_by_id.insert(entry.id.clone(), icons);
            }
        }

        if let Some(client) = shared_client {
            if !pending_downloads.is_empty() {
                let semaphore = std::sync::Arc::new(tokio::sync::Semaphore::new(
                    ICON_HYDRATION_CONCURRENCY,
                ));
                let cache_dir = self.icon_cache_dir();
                let base_url = registry.base_url.clone();
                let allow_loopback = self.allow_loopback_http;
                let mut join_set = tokio::task::JoinSet::new();

                for (plugin_id, rel_path, digest) in pending_downloads {
                    let permit_sem = std::sync::Arc::clone(&semaphore);
                    let client = client.clone();
                    let cache_dir = cache_dir.clone();
                    let base_url = base_url.clone();
                    join_set.spawn(async move {
                        let Ok(_permit) = permit_sem.acquire_owned().await else {
                            return None;
                        };
                        let file_url = format!("{base_url}{plugin_id}/{rel_path}");
                        if !validate_url_scheme(&file_url, allow_loopback) {
                            return None;
                        }
                        let bytes = download_bytes_bounded(&client, &file_url, MAX_ASSET_BYTES)
                            .await
                            .ok()?;
                        if !PluginManager::matches_png_digest(&bytes, &digest) {
                            return None;
                        }
                        let cache_path = cache_dir.join(format!("{}.png", digest.sha256));
                        let _ = write_file_atomic(&cache_path, &bytes);
                        Some((plugin_id, rel_path, png_to_data_url(&bytes)))
                    });
                }

                let _ = tokio::time::timeout(ICON_HYDRATION_BUDGET, async {
                    while let Some(joined) = join_set.join_next().await {
                        if let Ok(Some((plugin_id, rel_path, data_url))) = joined {
                            let icons = icons_by_id.entry(plugin_id).or_default();
                            assign_icon_slot(icons, rel_path, Some(data_url));
                        }
                    }
                })
                .await;
                join_set.abort_all();
            }
        }

        self.prune_unused_icon_cache(&active_hashes);
        icons_by_id
    }

    pub(super) fn validate_registry(&self, registry: &PluginRegistry) -> Result<(), String> {
        if registry.registry_version != "1.0" {
            return Err(format!(
                "不支持的插件市场版本：{}",
                registry.registry_version
            ));
        }
        validate_base_url(
            &registry.base_url,
            &self.registry_url,
            self.allow_loopback_http,
        )?;
        Ok(())
    }

    pub(super) fn load_cached_registry(&self) -> Option<(RegistryCacheFile, Option<SystemTime>)> {
        let path = self.registry_cache_path();
        let meta = fs::symlink_metadata(&path).ok()?;
        if is_symlink_or_reparse(&meta) || !meta.is_file() {
            return None;
        }
        let mtime = meta.modified().ok();
        let bytes = read_bounded_regular_file(&path, MAX_REGISTRY_BYTES).ok()?;
        let cache: RegistryCacheFile = serde_json::from_slice(&bytes).ok()?;
        self.validate_registry(&cache.registry).ok()?;
        Some((cache, mtime))
    }

    pub(super) async fn fetch_registry_core(
        &self,
        force_refresh: bool,
    ) -> Result<(PluginRegistry, bool, Option<String>), HostError> {
        if !force_refresh {
            if let Some((cache, Some(mtime))) = self.load_cached_registry() {
                if let Ok(age) = SystemTime::now().duration_since(mtime) {
                    if age <= REGISTRY_CACHE_TTL {
                        return Ok((cache.registry, true, Some(cache.cached_at)));
                    }
                }
            }
        }

        let fetch_result: Result<PluginRegistry, String> = async {
            let map_registry_err = |e: FetchError| match e {
                FetchError::TooLarge { max_bytes } => {
                    format!("插件市场索引超过大小上限（{max_bytes} 字节）")
                }
                FetchError::Transport(detail) => detail,
            };
            let bytes = if let Some(public_key) = &self.registry_public_key {
                let sig_url = format!("{}.sig", self.registry_url);
                let (reg_res, sig_res) = tokio::join!(
                    self.fetch_bytes_bounded(&self.registry_url, MAX_REGISTRY_BYTES),
                    self.fetch_bytes_bounded(&sig_url, MAX_SIGNATURE_BYTES),
                );
                let bytes = reg_res.map_err(map_registry_err)?;
                let sig_bytes = sig_res.map_err(|e| match e {
                    FetchError::TooLarge { .. } => "插件市场索引签名过大".to_string(),
                    FetchError::Transport(detail) => format!("获取插件市场索引签名失败：{detail}"),
                })?;
                let sig_text = String::from_utf8(sig_bytes)
                    .map_err(|_| "插件市场索引签名格式无效".to_string())?;
                verify_registry_signature(&bytes, &sig_text, public_key)?;
                bytes
            } else {
                self.fetch_bytes_bounded(&self.registry_url, MAX_REGISTRY_BYTES)
                    .await
                    .map_err(map_registry_err)?
            };
            let registry: PluginRegistry = serde_json::from_slice(&bytes)
                .map_err(|e| format!("解析插件市场索引失败：{e}"))?;
            self.validate_registry(&registry)?;
            Ok(registry)
        }
        .await;

        match fetch_result {
            Ok(registry) => {
                let cached_at = now_rfc3339_utc();
                let cache_file = RegistryCacheFile {
                    cached_at: cached_at.clone(),
                    registry: registry.clone(),
                };
                if let Ok(mut serialized) = serde_json::to_vec_pretty(&cache_file) {
                    serialized.push(b'\n');
                    let _ = write_file_atomic(&self.registry_cache_path(), &serialized);
                }
                Ok((registry, false, Some(cached_at)))
            }
            Err(detail) => {
                if let Some((cache, _)) = self.load_cached_registry() {
                    return Ok((cache.registry, true, Some(cache.cached_at)));
                }
                Err(HostError::with_params(
                    "host.plugins.registryFetchFailed",
                    json!({ "detail": detail }),
                    format!("获取插件市场索引失败：{detail}"),
                ))
            }
        }
    }

    pub async fn fetch_registry(
        &self,
        force_refresh: bool,
    ) -> Result<RegistryFetchResponse, HostError> {
        let (registry, from_cache, cached_at) = self.fetch_registry_core(force_refresh).await?;
        let plugin_icons = self.hydrate_registry_icons(&registry, !from_cache).await;
        Ok(RegistryFetchResponse {
            registry,
            from_cache,
            cached_at,
            plugin_icons,
        })
    }
}
