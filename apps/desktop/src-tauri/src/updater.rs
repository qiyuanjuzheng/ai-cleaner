use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
#[cfg(any(windows, target_os = "linux"))]
use tauri::Manager;
use tauri::{AppHandle, Config, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::HostError;

pub const RELEASES_URL: &str = "https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest";
const API_RELEASES_URL: &str = "https://api.github.com/repos/qiyuanjuzheng/ai-cleaner/releases";
const MAX_CHANGELOG_ENTRIES: usize = 10;
/// 发布脚本约定的「用户关心的变化」段落标题。
const CHANGELOG_SECTION_HEADING: &str = "版本变化";

/// 待确认安装的更新对象；确认后由 `install_update` 执行。
pub type PendingUpdate = std::sync::Mutex<Option<Update>>;

#[derive(Debug, Clone, Serialize)]
pub struct ReleaseNote {
    pub version: String,
    pub notes: String,
}

/// `check_for_updates` 的结构化结果；弹窗与提示由前端渲染。
///
/// 注意：enum 上的 `rename_all` 只作用于变体名，字段名由 `rename_all_fields` 负责——
/// 此前漏了后者，Rust 实际输出 snake_case 字段，前端读到 `currentVersion` 为空，
/// 弹窗「当前版本」一直显示不出来（单测用 camelCase mock，未暴露此问题）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "status")]
pub enum UpdateCheckStatus {
    #[serde(rename = "up-to-date")]
    UpToDate {
        /// 应用当前版本，供「已是最新」提示展示。
        current_version: String,
    },
    #[serde(rename = "no-endpoints")]
    NoEndpoints,
    #[serde(rename = "update-available")]
    UpdateAvailable {
        current_version: String,
        version: String,
        /// DEB/RPM 安装无法原地升级，前端改为引导前往下载页。
        manual_download: bool,
        changelog: Vec<ReleaseNote>,
    },
}

fn parse_plugin_config(config: &Config) -> Option<tauri_plugin_updater::Config> {
    let raw = config.plugins.0.get("updater")?;
    let parsed: tauri_plugin_updater::Config = serde_json::from_value(raw.clone()).ok()?;
    if parsed.pubkey.trim().is_empty() {
        return None;
    }
    Some(parsed)
}

pub(crate) fn is_plugin_configured(config: &Config) -> bool {
    parse_plugin_config(config).is_some()
}

pub(crate) fn has_update_endpoints(config: &Config) -> bool {
    parse_plugin_config(config).is_some_and(|updater| !updater.endpoints.is_empty())
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<UpdateCheckStatus, HostError> {
    eprintln!("aicleaner-updater: check requested");
    if !has_update_endpoints(app.config()) {
        eprintln!("aicleaner-updater: no endpoints configured");
        return Ok(UpdateCheckStatus::NoEndpoints);
    }

    let builder = app.updater_builder();
    #[cfg(windows)]
    let builder = {
        let app = app.clone();
        builder.on_before_exit(move || {
            app.state::<crate::HostState>().sidecar.shutdown_blocking();
            app.cleanup_before_exit();
        })
    };
    let updater = builder.build().map_err(|error| {
        HostError::with_params(
            "host.updater.startFailed",
            json!({ "detail": error.to_string() }),
            format!("无法启动更新检查：{error}"),
        )
    })?;
    let update = tokio::time::timeout(Duration::from_secs(30), updater.check())
        .await
        .map_err(|_| HostError::new("host.updater.timeout", "检查更新超时，请稍后重试。"))?
        .map_err(|error| {
            HostError::with_params(
                "host.updater.checkFailed",
                json!({ "detail": error.to_string() }),
                format!("检查更新失败：{error}"),
            )
        })?;
    let Some(update) = update else {
        eprintln!("aicleaner-updater: already up to date");
        return Ok(UpdateCheckStatus::UpToDate {
            current_version: app.package_info().version.to_string(),
        });
    };
    eprintln!("aicleaner-updater: update {} -> {} found", update.current_version, update.version);

    #[cfg(target_os = "linux")]
    let manual_download = app.env().appimage.is_none();
    #[cfg(not(target_os = "linux"))]
    let manual_download = false;

    let status = UpdateCheckStatus::UpdateAvailable {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        manual_download,
        changelog: fetch_changelog(
            &update.current_version,
            &update.version,
            update.body.clone(),
        )
        .await,
    };
    if let Ok(mut guard) = pending.lock() {
        *guard = Some(update);
    }
    Ok(status)
}

#[tauri::command]
pub async fn install_update(
    #[cfg_attr(windows, allow(unused_variables))] app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<(), HostError> {
    let stored = {
        let mut guard = pending
            .lock()
            .map_err(|_| HostError::new("host.updater.lockPoisoned", "更新状态锁损坏"))?;
        guard.take()
    };
    let Some(update) = stored else {
        return Err(HostError::new(
            "host.updater.noPendingUpdate",
            "尚未发现可用更新，请先检查更新。",
        ));
    };

    let result = update.download_and_install(|_, _| {}, || {}).await;
    if let Err(error) = result {
        // 保留更新对象，允许用户重试安装。
        if let Ok(mut guard) = pending.lock() {
            *guard = Some(update);
        }
        return Err(HostError::with_params(
            "host.updater.installFailed",
            json!({ "detail": error.to_string() }),
            format!("安装更新失败：{error}"),
        ));
    }
    #[cfg(not(windows))]
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub async fn open_releases_page() -> Result<(), HostError> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(target_os = "windows")]
    let program = "cmd";
    #[cfg(target_os = "linux")]
    let program = "xdg-open";

    let mut command = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
        command.args(["/C", "start", "", RELEASES_URL]);
    }
    #[cfg(not(target_os = "windows"))]
    command.arg(RELEASES_URL);
    command.spawn().map_err(|error| {
        HostError::with_params(
            "host.updater.openReleasesFailed",
            json!({ "detail": error.to_string() }),
            format!("无法打开下载页：{error}"),
        )
    })?;
    Ok(())
}

/// 列出 `(current, latest]` 之间的发布说明；拉取失败或版本无法解析时退回更新源自带说明。
async fn fetch_changelog(
    current: &str,
    latest: &str,
    fallback_notes: Option<String>,
) -> Vec<ReleaseNote> {
    match fetch_github_releases().await {
        Ok(releases) => collect_changelog(&releases, current, latest, fallback_notes),
        Err(_) => fallback_changelog(latest, fallback_notes),
    }
}

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

async fn fetch_github_releases() -> Result<Vec<GithubRelease>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|error| format!("无法创建请求客户端：{error}"))?;
    let response = client
        .get(format!("{API_RELEASES_URL}?per_page=30"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "ai-cleaner-desktop")
        .send()
        .await
        .map_err(|error| format!("获取发布列表失败：{error}"))?;
    let releases = response
        .json::<Vec<GithubRelease>>()
        .await
        .map_err(|error| format!("解析发布列表失败：{error}"))?;
    if releases.is_empty() {
        return Err("发布列表为空".into());
    }
    Ok(releases)
}

fn fallback_changelog(latest: &str, notes: Option<String>) -> Vec<ReleaseNote> {
    vec![ReleaseNote {
        version: strip_v(latest).to_string(),
        notes: notes
            .as_deref()
            .map(extract_user_changelog)
            .unwrap_or_else(|| "详见发布页。".to_string()),
    }]
}

fn collect_changelog(
    releases: &[GithubRelease],
    current: &str,
    latest: &str,
    fallback_notes: Option<String>,
) -> Vec<ReleaseNote> {
    let (Some(current_version), Some(latest_version)) = (parse_version(current), parse_version(latest)) else {
        return fallback_changelog(latest, fallback_notes);
    };

    let mut entries: Vec<(Vec<u64>, ReleaseNote)> = releases
        .iter()
        .filter(|release| !release.draft && !release.prerelease)
        .filter_map(|release| {
            let version = parse_version(&release.tag_name)?;
            Some((
                version,
                ReleaseNote {
                    version: strip_v(&release.tag_name).to_string(),
                    notes: release
                        .body
                        .clone()
                        .map(|body| extract_user_changelog(&body))
                        .unwrap_or_default(),
                },
            ))
        })
        .filter(|(version, _)| {
            version_gt(version, &current_version) && version_le(version, &latest_version)
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let start = entries.len().saturating_sub(MAX_CHANGELOG_ENTRIES);
    let mut changelog: Vec<ReleaseNote> = entries.into_iter().skip(start).map(|(_, note)| note).collect();

    // 更新源自带的说明一定覆盖最新版本；GitHub API 尚未收录时补上，保证最新版有内容。
    let latest_display = strip_v(latest);
    if changelog
        .last()
        .is_none_or(|entry| entry.version != latest_display)
    {
        changelog.push(ReleaseNote {
            version: latest_display.to_string(),
            notes: fallback_notes
                .as_deref()
                .map(extract_user_changelog)
                .unwrap_or_default(),
        });
    }
    changelog
}

fn strip_v(version: &str) -> &str {
    version.strip_prefix('v').unwrap_or(version)
}

/// 从 Release body 提取面向用户的变更说明，供更新弹窗展示。
///
/// 发布脚本（generate-release-notes.sh）把用户关心的内容固定写在 `## 版本变化` 段，
/// 其后是与上一版本的 commit 对比、下载指引、签名与 SHA-256 校验说明——这些面向
/// GitHub 发布页，应用内更新用不上。优先只取该段；没有该段（手写说明或更新源
/// notes）时用全文兜底。剥离 markdown 格式与噪音行，输出每行一条的纯文本：
/// `# ` 开头为分组标题、`• ` 开头为条目，其余为普通说明。
fn extract_user_changelog(body: &str) -> String {
    let content =
        section_under_heading(body, CHANGELOG_SECTION_HEADING).unwrap_or_else(|| body.to_string());
    content
        .lines()
        .filter_map(clean_changelog_line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// 取 `## <heading>` 段落内容（到下一个同级 `## ` 标题为止）；找不到或为空返回 `None`。
fn section_under_heading(body: &str, heading: &str) -> Option<String> {
    let all: Vec<&str> = body.lines().collect();
    let target = format!("## {heading}");
    let start = all.iter().position(|line| line.trim() == target)? + 1;
    let end = all[start..]
        .iter()
        .position(|line| line.trim_start().starts_with("## "))
        .map_or(all.len(), |offset| start + offset);
    let section = all[start..end].join("\n");
    if section.trim().is_empty() {
        None
    } else {
        Some(section)
    }
}

/// 清洗单行：跳过图片与噪音行，去掉加粗、行内代码与链接 URL，
/// 列表项统一为 `• ` 前缀、标题行统一为 `# ` 前缀（前端按行型渲染），
/// 并剥掉行尾的提交哈希与 PR 引用。
fn clean_changelog_line(raw: &str) -> Option<String> {
    let mut line = raw.trim();
    if is_noise_line(line) {
        return None;
    }
    let mut is_heading = false;
    while let Some(rest) = line.strip_prefix('#') {
        line = rest.trim_start();
        is_heading = true;
    }
    let mut is_item = false;
    for prefix in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(prefix) {
            line = rest.trim_start();
            is_item = true;
            break;
        }
    }
    if line.is_empty() {
        return None;
    }
    let cleaned = strip_markdown_links(line)
        .replace("**", "")
        .replace("__", "")
        .replace('`', "");
    let cleaned = strip_trailing_references(cleaned.trim());
    if cleaned.is_empty() {
        return None;
    }
    Some(if is_heading {
        format!("# {cleaned}")
    } else if is_item {
        format!("• {cleaned}")
    } else {
        cleaned
    })
}

/// 与更新内容无关、只面向发布页的行：对比链接、署名、图片等。
fn is_noise_line(line: &str) -> bool {
    let lowered = line.to_lowercase();
    line.starts_with("![")
        || lowered.contains("full changelog")
        || lowered.starts_with("co-authored-by")
        || lowered.starts_with("signed-off-by")
        || line.contains("查看完整对比")
        || lowered.contains("/compare/")
}

/// `[文字](链接)` → `文字`；没有匹配的 `[` 原样保留。
fn strip_markdown_links(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let Some(label_end) = rest[start..].find("](").map(|offset| start + offset) else {
            result.push_str(rest);
            return result;
        };
        let url_start = label_end + 2;
        let Some(close) = rest[url_start..].find(')') else {
            result.push_str(rest);
            return result;
        };
        let label = &rest[start + 1..label_end];
        result.push_str(&rest[..start]);
        result.push_str(label);
        rest = &rest[url_start + close + 1..];
    }
    result.push_str(rest);
    result
}

/// 去掉行尾的 ` (提交哈希)` / ` (#PR)` 引用：`feat: x (#64) (6689e22)` → `feat: x`。
fn strip_trailing_references(line: &str) -> String {
    let mut result = line.trim().to_string();
    while result.ends_with(')') {
        let Some(open) = result.rfind('(') else { break };
        let inner = &result[open + 1..result.len() - 1];
        let is_sha = (7..=40).contains(&inner.len()) && inner.chars().all(|c| c.is_ascii_hexdigit());
        let is_pr =
            inner.len() > 1 && inner.starts_with('#') && inner[1..].chars().all(|c| c.is_ascii_digit());
        if !(is_sha || is_pr) {
            break;
        }
        result.truncate(open);
        result = result.trim_end().to_string();
    }
    result
}

/// `v1.2.3` / `1.2.3` → `[1, 2, 3]`；无法解析返回 `None`。
fn parse_version(version: &str) -> Option<Vec<u64>> {
    let parts: Vec<&str> = strip_v(version).split('.').collect();
    if parts.is_empty() {
        return None;
    }
    parts.iter().map(|part| part.parse::<u64>().ok()).collect()
}

fn version_gt(version: &[u64], other: &[u64]) -> bool {
    version_compare(version, other) == std::cmp::Ordering::Greater
}

fn version_le(version: &[u64], other: &[u64]) -> bool {
    version_compare(version, other) != std::cmp::Ordering::Greater
}

/// 逐段数值比较，短版本用 0 补齐（`1.0` 视同 `1.0.0`）。
fn version_compare(version: &[u64], other: &[u64]) -> std::cmp::Ordering {
    let len = version.len().max(other.len());
    for i in 0..len {
        let lhs = version.get(i).copied().unwrap_or(0);
        let rhs = other.get(i).copied().unwrap_or(0);
        match lhs.cmp(&rhs) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    std::cmp::Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn release(tag: &str, body: &str) -> GithubRelease {
        GithubRelease {
            tag_name: tag.to_string(),
            body: Some(body.to_string()),
            draft: false,
            prerelease: false,
        }
    }

    #[test]
    fn parses_versions_with_optional_v_prefix_and_segments() {
        assert_eq!(parse_version("v1.2.3"), Some(vec![1, 2, 3]));
        assert_eq!(parse_version("1.0"), Some(vec![1, 0]));
        assert_eq!(parse_version("1.0.10.2"), Some(vec![1, 0, 10, 2]));
        assert_eq!(parse_version("beta"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn compares_versions_with_zero_padding() {
        assert!(version_gt(&[1, 0, 1], &[1, 0]));
        assert!(!version_gt(&[1, 0, 0], &[1, 0, 0, 0]));
        assert!(version_le(&[1, 0], &[1, 0, 0]));
        assert!(version_gt(&[1, 10], &[1, 9, 9]));
        assert!(!version_gt(&[1, 0, 2], &[1, 0, 10]));
    }

    #[test]
    fn collects_changelog_between_current_and_latest_ascending() {
        let releases = vec![
            release("v1.0.4", "第四版说明"),
            release("v1.0.2", "第二版说明"),
            release("v1.0.3", "第三版说明"),
            release("v1.0.1", "第一版说明"),
        ];
        let changelog = collect_changelog(&releases, "1.0.1", "v1.0.4", None);
        let versions: Vec<&str> = changelog.iter().map(|n| n.version.as_str()).collect();
        assert_eq!(versions, vec!["1.0.2", "1.0.3", "1.0.4"]);
        assert_eq!(changelog[0].notes, "第二版说明");
    }

    #[test]
    fn skips_drafts_and_prereleases() {
        let mut draft = release("v1.1.0", "草稿");
        draft.draft = true;
        let mut pre = release("v1.0.5", "预发布");
        pre.prerelease = true;
        let releases = vec![draft, pre, release("v1.0.4", "正式")];
        let changelog = collect_changelog(&releases, "1.0.3", "1.0.4", None);
        let versions: Vec<&str> = changelog.iter().map(|n| n.version.as_str()).collect();
        assert_eq!(versions, vec!["1.0.4"]);
    }

    #[test]
    fn appends_feed_notes_when_latest_release_not_on_github_yet() {
        let releases = vec![release("v1.0.3", "第三版说明")];
        let changelog = collect_changelog(&releases, "1.0.2", "1.0.4", Some("第四版说明".into()));
        let versions: Vec<&str> = changelog.iter().map(|n| n.version.as_str()).collect();
        assert_eq!(versions, vec!["1.0.3", "1.0.4"]);
        assert_eq!(changelog[1].notes, "第四版说明");
    }

    #[test]
    fn caps_changelog_to_ten_entries_keeping_newest() {
        let releases: Vec<GithubRelease> = (1..=15)
            .rev()
            .map(|i| release(&format!("v1.0.{i}"), &format!("第 {i} 版")))
            .collect();
        let changelog = collect_changelog(&releases, "1.0.0", "1.0.15", None);
        assert_eq!(changelog.len(), MAX_CHANGELOG_ENTRIES);
        assert_eq!(changelog.first().unwrap().version, "1.0.6");
        assert_eq!(changelog.last().unwrap().version, "1.0.15");
    }

    #[test]
    fn falls_back_to_feed_notes_on_unparseable_versions() {
        let releases = vec![release("v1.0.4", "说明")];
        let changelog = collect_changelog(&releases, "dev-build", "v1.0.4", Some("最新说明".into()));
        assert_eq!(changelog.len(), 1);
        assert_eq!(changelog[0].version, "1.0.4");
        assert_eq!(changelog[0].notes, "最新说明");
    }

    #[test]
    fn fallback_changelog_uses_notes_or_link_hint() {
        assert_eq!(fallback_changelog("v1.2.0", None)[0].notes, "详见发布页。");
        assert_eq!(
            fallback_changelog("v1.2.0", Some("说明".into()))[0].notes,
            "说明"
        );
    }

    #[test]
    fn extracts_version_changes_section_and_strips_markdown() {
        // 模拟 generate-release-notes.sh 的真实结构：版本变化 → commit 对比 → 下载指引 → 校验说明。
        let body = concat!(
            "## 版本变化\n\n",
            "### 新增\n\n",
            "- **desktop**：会话分类默认按项目分组 (#64)\n",
            "- 更新弹窗展示版本间变更\n\n",
            "## 与上一版本（`v1.2.0`）的区别\n\n",
            "- feat(desktop): x (#64) (`6689e22`)\n\n",
            "[查看完整对比](https://github.com/qiyuanjuzheng/ai-cleaner/compare/v1.2.0...v1.3.0)\n\n",
            "## 下载与安装\n\n",
            "- **macOS 14.0 或更新版本**：下载 [Universal DMG](https://example.com/dmg)。\n\n",
            "### SHA-256 校验\n\n",
            "计算所下载文件的 SHA-256。\n",
        );
        let cleaned = extract_user_changelog(body);
        assert_eq!(
            cleaned,
            "# 新增\n• desktop：会话分类默认按项目分组\n• 更新弹窗展示版本间变更"
        );
    }

    #[test]
    fn whole_body_fallback_drops_noise_and_commit_references() {
        let body = concat!(
            "手动写的说明\n\n",
            "![截图](https://example.com/x.png)\n",
            "- feat: y (#63) (`50d6b9b`)\n",
            "Full Changelog: https://github.com/x/compare/v1...v2\n",
            "Co-Authored-By: someone\n",
        );
        assert_eq!(extract_user_changelog(body), "手动写的说明\n• feat: y");
    }

    #[test]
    fn strips_markdown_links_and_keeps_plain_text() {
        assert_eq!(
            extract_user_changelog("详见 [发布页](https://example.com) 了解"),
            "详见 发布页 了解"
        );
    }

    #[test]
    fn keeps_the_last_item_in_a_long_version_changes_section() {
        let items: String = (1..=20).map(|i| format!("- 变更 {i}\n")).collect();
        let body = format!(
            "## 版本变化\n\n### 优化与变更\n\n{items}\n## 下载与安装\n\n- 安装指引\n"
        );
        let cleaned = extract_user_changelog(&body);
        let lines: Vec<&str> = cleaned.lines().collect();
        assert_eq!(lines.last(), Some(&"• 变更 20"));
        assert_eq!(lines.len(), 21);
    }

    #[test]
    fn up_to_date_status_carries_current_version_for_toast() {
        let status = UpdateCheckStatus::UpToDate {
            current_version: "1.5.0".to_string(),
        };
        let value = serde_json::to_value(&status).expect("serialize UpdateCheckStatus");
        assert_eq!(
            value,
            json!({ "status": "up-to-date", "currentVersion": "1.5.0" })
        );
    }

    #[test]
    fn update_available_status_serializes_fields_as_camel_case() {
        // 回归：enum 的 rename_all 不重命名变体字段，漏掉 rename_all_fields 时
        // Rust 输出 current_version / manual_download，前端读到 undefined。
        let status = UpdateCheckStatus::UpdateAvailable {
            current_version: "1.4.0".to_string(),
            version: "1.5.0".to_string(),
            manual_download: false,
            changelog: vec![ReleaseNote {
                version: "1.5.0".to_string(),
                notes: "变更说明".to_string(),
            }],
        };
        let value = serde_json::to_value(&status).expect("serialize UpdateCheckStatus");
        assert_eq!(
            value,
            json!({
                "status": "update-available",
                "currentVersion": "1.4.0",
                "version": "1.5.0",
                "manualDownload": false,
                "changelog": [{ "version": "1.5.0", "notes": "变更说明" }],
            })
        );
    }

    fn config_with_updater(updater: Option<Value>) -> Config {
        let mut config: Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        config.plugins.0.clear();
        if let Some(value) = updater {
            config.plugins.0.insert("updater".to_string(), value);
        }
        config
    }

    #[test]
    fn default_tauri_conf_skips_updater_plugin_registration() {
        let config: Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        assert!(!is_plugin_configured(&config));
        assert!(!has_update_endpoints(&config));
    }

    #[test]
    fn missing_or_invalid_updater_config_is_not_configured() {
        let cases = [
            None,
            Some(Value::Null),
            Some(json!({})),
            Some(json!({ "pubkey": "" })),
            Some(json!({ "pubkey": "   " })),
            Some(json!({
                "endpoints": ["https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest/download/latest.json"]
            })),
            Some(json!({
                "pubkey": "test-updater-public-key",
                "endpoints": ["not a valid url"]
            })),
        ];

        for updater in cases {
            let config = config_with_updater(updater);
            assert!(!is_plugin_configured(&config));
            assert!(!has_update_endpoints(&config));
        }
    }

    #[test]
    fn pubkey_without_endpoints_enables_plugin_but_reports_no_endpoints() {
        let config = config_with_updater(Some(json!({
            "pubkey": "test-updater-public-key",
            "requireSignedVersion": true
        })));

        assert!(is_plugin_configured(&config));
        assert!(!has_update_endpoints(&config));
    }

    #[test]
    fn pubkey_with_https_endpoints_enables_plugin_and_update_checks() {
        let config = config_with_updater(Some(json!({
            "pubkey": "test-updater-public-key",
            "requireSignedVersion": true,
            "endpoints": [
                "https://github.com/qiyuanjuzheng/ai-cleaner/releases/latest/download/latest.json"
            ]
        })));

        assert!(is_plugin_configured(&config));
        assert!(has_update_endpoints(&config));
    }
}
