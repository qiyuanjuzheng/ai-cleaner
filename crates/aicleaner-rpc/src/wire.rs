use std::collections::{BTreeMap, HashSet};
use std::path::Path;

use serde_json::{json, Map, Value};

use aicleaner_core::inventory::{
    InventoryCleanupPlan, InventorySnapshot, InventorySourceSummary, McpServerEntry,
    RejectedInventorySource, SkillDedupeGroup, SkillEntity, SkillEntityKey, SkillMount,
    UnlinkedSkillMount,
};
use aicleaner_core::models::{
    CleanableItem, CleanupFailure, CleanupRecommendation, CleanupResult, LocalizedMessage,
    LocalizedParam, ScanCategory, SessionGuardSummary,
};
use aicleaner_core::platform::{FileTimestamp, PlatformAdapter, PlatformPath};
use aicleaner_core::storage::{
    DroppedPluginRule, InstalledPluginSnapshot, PluginLocaleBundle, PluginLocaleRuleCopy,
};
use aicleaner_core::uninstall::{
    UninstallBlocker, UninstallEntry, UninstallFailure, UninstallPlan, UninstallResult,
};
use aicleaner_core::rules::AIClientProfile;
use aicleaner_core::scan::{
    CleanupSelectionSummary, ClientScanSummary, ProjectSpaceItemKind, ScanItemSelection,
    ScanProgressEvent, ScanReport, SessionProjectID,
};
use aicleaner_core::utilities::format_iso8601_utc;

const INVENTORY_CLEANER_CLIENT_ID: &str = "inventory";
const INVENTORY_CLEANER_RULE_ID: &str = "inventory.skill-dedupe";

/// Wire serializers conforming to `protocol/rpc-v1.schema.json`.
pub fn timestamp(ts: FileTimestamp) -> Value {
    Value::String(format_iso8601_utc(ts))
}

pub fn project_id(project: &SessionProjectID) -> String {
    match project.workspace_path() {
        Some(path) => format!("workspace:{path}"),
        None => "unidentified".to_string(),
    }
}

pub fn category_str(category: ScanCategory) -> &'static str {
    match category {
        ScanCategory::Sessions => "sessions",
        ScanCategory::Cache => "cache",
        ScanCategory::Temporary => "temporary",
        ScanCategory::Logs => "logs",
        ScanCategory::Custom => "custom",
        ScanCategory::ProtectedData => "protectedData",
    }
}

pub fn recommendation_str(rec: CleanupRecommendation) -> &'static str {
    match rec {
        CleanupRecommendation::Recommended => "recommended",
        CleanupRecommendation::ReviewSuggested => "reviewSuggested",
        CleanupRecommendation::NotRecommended => "notRecommended",
    }
}

pub fn project_space_kind_str(kind: ProjectSpaceItemKind) -> &'static str {
    match kind {
        ProjectSpaceItemKind::Session => "session",
        ProjectSpaceItemKind::TaskWorkspace => "taskWorkspace",
        ProjectSpaceItemKind::Worktree => "worktree",
    }
}

pub fn localized_message(message: &LocalizedMessage) -> Value {
    let mut fields = Map::new();
    fields.insert("key".to_string(), Value::String(message.key.clone()));
    if !message.params.is_empty() {
        let mut param_map = Map::new();
        for (k, v) in &message.params {
            param_map.insert(k.clone(), localized_param(v));
        }
        fields.insert("params".to_string(), Value::Object(param_map));
    }
    Value::Object(fields)
}

fn localized_param(param: &LocalizedParam) -> Value {
    match param {
        LocalizedParam::String(s) => Value::String(s.clone()),
        LocalizedParam::Int(i) => json!(i),
        LocalizedParam::Message(nested) => localized_message(nested),
    }
}

pub fn item(
    item: &CleanableItem,
    selected: &HashSet<String>,
    project_space_kind: Option<ProjectSpaceItemKind>,
) -> Value {
    let mut fields = Map::new();
    fields.insert("id".to_string(), json!(item.id));
    fields.insert("clientId".to_string(), json!(item.client_id));
    fields.insert("clientName".to_string(), json!(item.client_name));
    fields.insert("ruleId".to_string(), json!(item.rule_id));
    fields.insert("displayName".to_string(), json!(item.display_name));
    fields.insert(
        "preferredTitle".to_string(),
        json!(item.preferred_display_title()),
    );
    fields.insert("fileName".to_string(), json!(item.file_name));
    fields.insert(
        "path".to_string(),
        json!(PlatformPath::file_system_path(&item.path)),
    );
    fields.insert("category".to_string(), json!(category_str(item.category)));
    fields.insert(
        "recommendation".to_string(),
        json!(recommendation_str(item.recommendation)),
    );
    fields.insert("safetyNote".to_string(), json!(item.safety_note));
    fields.insert(
        "requiresIndividualSelection".to_string(),
        json!(item.requires_individual_selection),
    );
    fields.insert("bulkSelectable".to_string(), json!(item.is_bulk_selectable()));
    fields.insert("selected".to_string(), json!(selected.contains(&item.id)));
    fields.insert(
        "isRecentlyModified".to_string(),
        json!(item.is_recently_modified),
    );
    fields.insert(
        "isSessionArtifact".to_string(),
        json!(item.is_session_artifact),
    );
    fields.insert(
        "isWorktree".to_string(),
        json!(item.worktree_subpath.is_some()),
    );
    fields.insert("isDirectory".to_string(), json!(item.is_directory));
    fields.insert(
        "isCustom".to_string(),
        json!(
            item.client_id == INVENTORY_CLEANER_CLIENT_ID
                && item.rule_id == INVENTORY_CLEANER_RULE_ID
        ),
    );
    fields.insert("sizeBytes".to_string(), json!(item.size_bytes));
    fields.insert("fileCount".to_string(), json!(item.file_count));
    fields.insert("modifiedAt".to_string(), timestamp(item.modified_at));

    if let Some(kind) = project_space_kind {
        fields.insert(
            "projectSpaceKind".to_string(),
            json!(project_space_kind_str(kind)),
        );
    }
    if let Some(ref title) = item.session_title {
        fields.insert("sessionTitle".to_string(), json!(title));
    }
    if let Some(ref project) = item.session_project_name {
        fields.insert("sessionProjectName".to_string(), json!(project));
    }
    if let Some(ref reason) = item.hard_protection_reason {
        fields.insert("hardProtectionReason".to_string(), json!(reason));
    }
    if let Some(ref badge) = item.source_badge {
        fields.insert("sourceBadge".to_string(), json!(badge));
    }
    if let Some(ref badge_key) = item.source_badge_key {
        fields.insert("sourceBadgeKey".to_string(), json!(badge_key));
    }
    if let Some(ref msg) = item.display_name_message {
        fields.insert("displayNameMessage".to_string(), localized_message(msg));
    }
    if let Some(msg) = item.preferred_title_message() {
        fields.insert("preferredTitleMessage".to_string(), localized_message(&msg));
    }
    if let Some(ref msg) = item.safety_note_message {
        fields.insert("safetyNoteMessage".to_string(), localized_message(msg));
    }
    if let Some(ref msg) = item.hard_protection_message {
        fields.insert("hardProtectionMessage".to_string(), localized_message(msg));
    }
    if item.is_guarded_active_session() {
        fields.insert("isGuardedActiveSession".to_string(), json!(true));
        let reasons: Vec<Value> = item
            .session_activity_guard_reasons
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .map(|reason| {
                let mut reason_fields = Map::new();
                reason_fields.insert("key".to_string(), json!(reason.key));
                if let Some(ref detail) = reason.detail {
                    reason_fields.insert("detail".to_string(), json!(detail));
                }
                if let Some(ref msg) = reason.message {
                    reason_fields.insert("message".to_string(), localized_message(msg));
                }
                Value::Object(reason_fields)
            })
            .collect();
        fields.insert("sessionGuardReasons".to_string(), Value::Array(reasons));
    }
    Value::Object(fields)
}

pub fn summary(report: &ScanReport, platform: &dyn PlatformAdapter) -> Value {
    let displayed = report.all_displayed_items();
    let worktrees: Vec<&CleanableItem> = displayed
        .iter()
        .filter(|i| i.worktree_subpath.is_some())
        .collect();
    let worktree_size_bytes: i64 = worktrees.iter().map(|i| i.size_bytes).sum();
    let project_spaces = report
        .project_space_index
        .summaries(&displayed, Some(platform));
    let project_space_size_bytes: i64 = project_spaces.iter().map(|p| p.identified_bytes).sum();
    let safe_buckets = ScanItemSelection::safe_buckets(&displayed);
    let preserved_session_count = ScanItemSelection::preserved_session_count(&displayed);

    json!({
        "scannedAt": timestamp(report.scanned_at),
        "totalBuiltInProfilesCount": report.total_built_in_profiles_count,
        "detectedBuiltInClientsCount": report.detected_built_in_clients_count,
        "skippedProtectedCount": report.skipped_protected_count,
        "totalSizeBytes": report.total_size_bytes,
        "recommendedSizeBytes": report.recommended_size_bytes,
        "reviewSuggestedSizeBytes": report.review_suggested_size_bytes,
        "protectedSizeBytes": report.protected_size_bytes,
        "totalDiskFootprintBytes": report.total_disk_footprint_bytes,
        "totalItemCount": report.total_item_count,
        "totalRecommendedCount": report.total_recommended_count,
        "totalReviewSuggestedCount": report.total_review_suggested_count,
        "totalProtectedItemCount": report.total_protected_item_count,
        "worktreeCount": worktrees.len(),
        "worktreeSizeBytes": worktree_size_bytes,
        "projectSpaceCount": project_spaces.len(),
        "projectSpaceSizeBytes": project_space_size_bytes,
        "safeBuckets": safe_buckets.into_iter().map(|bucket| {
            json!({
                "category": category_str(bucket.category),
                "itemCount": bucket.item_count,
                "totalBytes": bucket.total_bytes,
                "clientIds": bucket.client_ids,
            })
        }).collect::<Vec<_>>(),
        "preservedSessionCount": preserved_session_count,
    })
}

pub fn client(summary: &ClientScanSummary, install_status: Option<(bool, bool)>) -> Value {
    let mut fields = Map::new();
    fields.insert("id".to_string(), json!(summary.id()));
    fields.insert("name".to_string(), json!(summary.profile.name));
    fields.insert("symbolName".to_string(), json!(summary.profile.symbol_name));
    fields.insert("accentToken".to_string(), json!(summary.profile.accent_token));
    fields.insert(
        "kind".to_string(),
        serde_json::to_value(summary.profile.kind).unwrap_or(Value::String("builtIn".to_string())),
    );
    fields.insert("itemCount".to_string(), json!(summary.item_count()));
    fields.insert("totalSizeBytes".to_string(), json!(summary.total_size_bytes));
    fields.insert(
        "recommendedSizeBytes".to_string(),
        json!(summary.recommended_size_bytes),
    );
    fields.insert(
        "reviewSuggestedSizeBytes".to_string(),
        json!(summary.review_suggested_size_bytes),
    );
    fields.insert(
        "protectedSizeBytes".to_string(),
        json!(summary.protected_size_bytes),
    );
    if let Some((installed, running)) = install_status {
        fields.insert(
            "install".to_string(),
            json!({
                "installed": installed,
                "running": running,
            }),
        );
    }
    Value::Object(fields)
}

pub fn progress(event: &ScanProgressEvent, scan_id: &str) -> Value {
    let clients: Vec<Value> = event
        .clients
        .iter()
        .map(|client| {
            let mut fields = Map::new();
            fields.insert("id".to_string(), json!(client.id));
            fields.insert("name".to_string(), json!(client.name));
            fields.insert("symbolName".to_string(), json!(client.symbol_name));
            fields.insert("accentToken".to_string(), json!(client.accent_token));
            fields.insert(
                "kind".to_string(),
                serde_json::to_value(client.kind).unwrap_or(Value::String("builtIn".to_string())),
            );
            fields.insert(
                "state".to_string(),
                serde_json::to_value(client.state).unwrap_or(Value::String("pending".to_string())),
            );
            fields.insert("cleanableBytes".to_string(), json!(client.cleanable_bytes));
            fields.insert("itemCount".to_string(), json!(client.item_count));
            if let Some(seq) = client.measured_seq {
                fields.insert("measuredSeq".to_string(), json!(seq));
            }
            Value::Object(fields)
        })
        .collect();

    json!({
        "scanId": scan_id,
        "stage": serde_json::to_value(event.stage).unwrap_or(Value::String("preparing".to_string())),
        "scannedFileCount": event.scanned_file_count,
        "cleanableBytes": event.cleanable_bytes,
        "clients": clients,
    })
}

pub fn selection(summary: &CleanupSelectionSummary, revision: usize) -> Value {
    json!({
        "selectionRevision": revision,
        "selectedCount": summary.items.len(),
        "selectedBytes": summary.total_bytes,
        "hasNotRecommended": !summary.risk_items.is_empty(),
        "hasReviewSuggested": summary.has_review_suggested,
    })
}

pub fn cleanup(result: &CleanupResult) -> Value {
    let empty_selected = HashSet::new();
    let trashed: Vec<Value> = result
        .trashed_items
        .iter()
        .map(|record| {
            let trash_path = record
                .resulting_trash_path
                .as_ref()
                .map(|p| Value::String(PlatformPath::file_system_path(p)))
                .unwrap_or(Value::Null);
            json!({
                "item": item(&record.item, &empty_selected, None),
                "resultingTrashPath": trash_path,
                "trashedBytes": record.trashed_bytes,
            })
        })
        .collect();
    let skipped: Vec<Value> = result
        .skipped_protected_items
        .iter()
        .map(cleanup_failure)
        .collect();
    let failed: Vec<Value> = result.failed_items.iter().map(cleanup_failure).collect();

    let mut fields = Map::new();
    fields.insert("trashedItems".to_string(), Value::Array(trashed));
    fields.insert("skippedProtectedItems".to_string(), Value::Array(skipped));
    fields.insert("failedItems".to_string(), Value::Array(failed));
    fields.insert("trashedCount".to_string(), json!(result.trashed_count()));
    fields.insert("freedBytes".to_string(), json!(result.freed_bytes));
    fields.insert("completedAt".to_string(), timestamp(result.completed_at));
    if !result.session_guard.is_empty() {
        fields.insert(
            "sessionGuard".to_string(),
            session_guard(&result.session_guard),
        );
    }
    Value::Object(fields)
}

fn cleanup_failure(failure: &CleanupFailure) -> Value {
    let empty_selected = HashSet::new();
    let mut fields = Map::new();
    fields.insert(
        "item".to_string(),
        item(&failure.item, &empty_selected, None),
    );
    fields.insert("reason".to_string(), json!(failure.reason));
    if let Some(ref msg) = failure.reason_message {
        fields.insert("reasonMessage".to_string(), localized_message(msg));
    }
    Value::Object(fields)
}

pub fn session_guard(summary: &SessionGuardSummary) -> Value {
    json!({
        "guardedActiveSessionCount": summary.guarded_active_session_count,
        "overriddenActiveSessionCount": summary.overridden_active_session_count,
        "runningLockBlockedCount": summary.running_lock_blocked_count,
        "guardedActiveSessionNames": summary.guarded_active_session_names,
        "overriddenActiveSessionNames": summary.overridden_active_session_names,
    })
}

pub fn uninstall_plan(plan: &UninstallPlan) -> Value {
    let entries: Vec<Value> = plan.entries.iter().map(uninstall_entry).collect();
    let skipped: Vec<Value> = plan
        .skipped
        .iter()
        .map(|s| {
            let mut fields = Map::new();
            fields.insert("displayName".to_string(), json!(s.display_name));
            fields.insert("path".to_string(), json!(s.path));
            fields.insert("reason".to_string(), json!(s.reason));
            if let Some(ref msg) = s.reason_message {
                fields.insert("reasonMessage".to_string(), localized_message(msg));
            }
            Value::Object(fields)
        })
        .collect();
    let blockers: Vec<Value> = plan.blockers.iter().map(uninstall_blocker).collect();
    let warning_messages: Vec<Value> = plan
        .warning_messages
        .iter()
        .map(localized_message)
        .collect();
    json!({
        "clientId": plan.client_id,
        "clientName": plan.client_name,
        "includeUserData": plan.include_user_data,
        "includeCredentials": plan.include_credentials,
        "totalBytes": plan.total_bytes(),
        "isExecutable": plan.is_executable(),
        "entries": entries,
        "skipped": skipped,
        "blockers": blockers,
        "warnings": plan.warnings,
        "warningMessages": warning_messages,
    })
}

pub fn uninstall_result(result: &UninstallResult) -> Value {
    let trashed: Vec<Value> = result
        .trashed
        .iter()
        .map(|record| {
            let trash_path = record
                .resulting_trash_path
                .as_ref()
                .map(|p| Value::String(PlatformPath::file_system_path(p)))
                .unwrap_or(Value::Null);
            json!({
                "entry": uninstall_entry(&record.entry),
                "resultingTrashPath": trash_path,
                "trashedBytes": record.trashed_bytes,
            })
        })
        .collect();
    let package_outcomes: Vec<Value> = result
        .package_outcomes
        .iter()
        .map(|outcome| {
            let mut fields = Map::new();
            fields.insert("entry".to_string(), uninstall_entry(&outcome.entry));
            fields.insert("commandLine".to_string(), json!(outcome.command_line));
            fields.insert("success".to_string(), json!(outcome.success));
            fields.insert("message".to_string(), json!(outcome.message));
            if let Some(ref detail) = outcome.message_detail {
                fields.insert("messageDetail".to_string(), localized_message(detail));
            }
            Value::Object(fields)
        })
        .collect();
    let skipped: Vec<Value> = result.skipped.iter().map(uninstall_failure).collect();
    let failed: Vec<Value> = result.failed.iter().map(uninstall_failure).collect();

    json!({
        "clientId": result.client_id,
        "clientName": result.client_name,
        "trashed": trashed,
        "packageOutcomes": package_outcomes,
        "skipped": skipped,
        "failed": failed,
        "freedBytes": result.freed_bytes,
        "hasFailures": result.has_failures(),
        "completedAt": timestamp(result.completed_at),
    })
}

fn uninstall_entry(entry: &UninstallEntry) -> Value {
    let path_val = entry
        .path
        .as_ref()
        .map(|p| Value::String(PlatformPath::file_system_path(p)))
        .unwrap_or(Value::Null);
    let cmd_val = entry
        .package_step
        .as_ref()
        .map(|step| Value::String(step.command_line()))
        .or_else(|| {
            entry
                .windows_uninstaller
                .as_ref()
                .map(|step| Value::String(step.command_line()))
        })
        .unwrap_or(Value::Null);
    let mut fields = Map::new();
    fields.insert("id".to_string(), json!(entry.id));
    fields.insert("kind".to_string(), json!(entry.kind.as_str()));
    fields.insert("tier".to_string(), json!(entry.tier.as_str()));
    fields.insert("displayName".to_string(), json!(entry.display_name));
    fields.insert("path".to_string(), path_val);
    fields.insert("commandLine".to_string(), cmd_val);
    fields.insert("sizeBytes".to_string(), json!(entry.size_bytes));
    fields.insert("fileCount".to_string(), json!(entry.file_count));
    fields.insert("isDirectory".to_string(), json!(entry.is_directory));
    fields.insert("isPackage".to_string(), json!(entry.is_package()));
    if entry.is_native_uninstaller() {
        fields.insert("isNativeUninstaller".to_string(), json!(true));
    }
    Value::Object(fields)
}

fn uninstall_blocker(blocker: &UninstallBlocker) -> Value {
    match blocker {
        UninstallBlocker::Running { process } => json!({
            "kind": "running",
            "process": process,
            "message": blocker.message(),
        }),
        UninstallBlocker::NothingToUninstall => json!({
            "kind": "nothingToUninstall",
            "message": blocker.message(),
        }),
        UninstallBlocker::ProtectionUnreadable => json!({
            "kind": "protectionUnreadable",
            "message": blocker.message(),
        }),
    }
}

fn uninstall_failure(failure: &UninstallFailure) -> Value {
    let mut fields = Map::new();
    fields.insert("entry".to_string(), uninstall_entry(&failure.entry));
    fields.insert("reason".to_string(), json!(failure.reason));
    if let Some(ref msg) = failure.reason_message {
        fields.insert("reasonMessage".to_string(), localized_message(msg));
    }
    Value::Object(fields)
}

pub fn built_in_client_pack(
    profile: &AIClientProfile,
    enabled: bool,
    has_uninstall: bool,
    home_directory: &Path,
) -> Value {
    let normalized_home = PlatformPath::normalize_path(home_directory);
    let home_prefix = format!("{normalized_home}/");
    let rule_payloads: Vec<Value> = profile
        .rules
        .iter()
        .map(|rule| {
            let display_path = if rule.path.starts_with('/')
                || PlatformPath::has_windows_drive_prefix(&rule.path)
            {
                let normalized_rule = PlatformPath::normalize(&rule.path);
                if let Some(rel) = normalized_rule.strip_prefix(&home_prefix) {
                    format!("~/{rel}")
                } else {
                    normalized_rule
                }
            } else {
                format!("~/{}", rule.path)
            };
            json!({
                "id": rule.id,
                "displayName": rule.display_name,
                "category": category_str(rule.category),
                "path": display_path,
                "recommendation": recommendation_str(rule.recommendation),
            })
        })
        .collect();

    let temp_sigs: Vec<String> = profile
        .temp_signatures
        .iter()
        .map(|s| s.display_pattern())
        .collect();

    json!({
        "id": profile.id,
        "name": profile.name,
        "symbolName": profile.symbol_name,
        "accentToken": profile.accent_token,
        "description": profile.description,
        "protectedSummary": profile.protected_summary,
        "enabled": enabled,
        "ruleCount": profile.rules.len(),
        "hasUninstall": has_uninstall,
        "tempSignatures": temp_sigs,
        "rules": rule_payloads,
    })
}

pub fn plugin(snapshot: &InstalledPluginSnapshot) -> Value {
    let mut fields = Map::new();
    fields.insert("id".to_string(), json!(snapshot.id));
    fields.insert(
        "kind".to_string(),
        serde_json::to_value(snapshot.kind).unwrap_or(Value::String("client".to_string())),
    );
    fields.insert("version".to_string(), json!(snapshot.version));
    fields.insert("name".to_string(), json!(snapshot.name));
    fields.insert("description".to_string(), json!(snapshot.description));
    fields.insert("enabled".to_string(), json!(snapshot.enabled));
    fields.insert(
        "status".to_string(),
        serde_json::to_value(snapshot.status).unwrap_or(Value::String("active".to_string())),
    );
    fields.insert(
        "trustTier".to_string(),
        serde_json::to_value(snapshot.trust_tier)
            .unwrap_or(Value::String("community".to_string())),
    );
    fields.insert("tampered".to_string(), json!(snapshot.tampered));
    fields.insert("ruleCount".to_string(), json!(snapshot.rule_count));
    fields.insert(
        "droppedRules".to_string(),
        Value::Array(
            snapshot
                .dropped_rules
                .iter()
                .map(dropped_plugin_rule)
                .collect(),
        ),
    );
    fields.insert("hasUninstall".to_string(), json!(snapshot.has_uninstall));
    fields.insert(
        "uninstallActive".to_string(),
        json!(snapshot.uninstall_active),
    );
    fields.insert("locales".to_string(), plugin_locales(&snapshot.locales));

    if let Some(ref ext) = snapshot.extends_client_id {
        fields.insert("extendsClientId".to_string(), json!(ext));
    }
    if let Some(ref author) = snapshot.author {
        fields.insert("author".to_string(), json!(author));
    }
    if let Some(ref homepage) = snapshot.homepage {
        fields.insert("homepage".to_string(), json!(homepage));
    }
    if let Some(ref accent) = snapshot.accent_color {
        fields.insert("accentColor".to_string(), json!(accent));
    }
    if let Some(ref logo) = snapshot.logo_data_url {
        fields.insert("logoDataUrl".to_string(), json!(logo));
    }
    if let Some(ref logo_light) = snapshot.logo_light_data_url {
        fields.insert("logoLightDataUrl".to_string(), json!(logo_light));
    }
    if let Some(ref logo_dark) = snapshot.logo_dark_data_url {
        fields.insert("logoDarkDataUrl".to_string(), json!(logo_dark));
    }
    if let Some(ref reason) = snapshot.error_reason {
        fields.insert("errorReason".to_string(), json!(reason));
    }
    if let Some(ref msg) = snapshot.error_message {
        fields.insert("errorMessage".to_string(), localized_message(msg));
    }
    Value::Object(fields)
}

fn dropped_plugin_rule(rule: &DroppedPluginRule) -> Value {
    let mut fields = Map::new();
    fields.insert("ruleId".to_string(), json!(rule.rule_id));
    fields.insert("path".to_string(), json!(rule.path));
    fields.insert("reason".to_string(), json!(rule.reason));
    if let Some(ref msg) = rule.reason_message {
        fields.insert("reasonMessage".to_string(), localized_message(msg));
    }
    Value::Object(fields)
}

fn plugin_locales(locales: &BTreeMap<String, PluginLocaleBundle>) -> Value {
    let mut out = Map::new();
    for (lang, bundle) in locales {
        out.insert(lang.clone(), plugin_locale_bundle(bundle));
    }
    Value::Object(out)
}

fn plugin_locale_bundle(bundle: &PluginLocaleBundle) -> Value {
    let mut rules_map = Map::new();
    for (rule_id, copy) in &bundle.rules {
        rules_map.insert(rule_id.clone(), plugin_locale_rule_copy(copy));
    }
    let mut install_map = Map::new();
    for (k, v) in &bundle.install_entries {
        install_map.insert(k.clone(), Value::String(v.clone()));
    }
    let mut fields = Map::new();
    fields.insert("rules".to_string(), Value::Object(rules_map));
    fields.insert("installEntries".to_string(), Value::Object(install_map));
    if let Some(ref name) = bundle.name {
        fields.insert("name".to_string(), json!(name));
    }
    if let Some(ref desc) = bundle.description {
        fields.insert("description".to_string(), json!(desc));
    }
    if let Some(ref summary) = bundle.protected_summary {
        fields.insert("protectedSummary".to_string(), json!(summary));
    }
    Value::Object(fields)
}

fn plugin_locale_rule_copy(copy: &PluginLocaleRuleCopy) -> Value {
    let mut fields = Map::new();
    if let Some(ref display_name) = copy.display_name {
        fields.insert("displayName".to_string(), json!(display_name));
    }
    if let Some(ref explanation) = copy.explanation {
        fields.insert("explanation".to_string(), json!(explanation));
    }
    Value::Object(fields)
}

pub fn inventory_snapshot(snapshot: &InventorySnapshot) -> Value {
    json!({
        "revision": snapshot.revision,
        "generatedAt": timestamp(snapshot.generated_at),
        "sources": snapshot.sources.iter().map(inventory_source_summary).collect::<Vec<_>>(),
        "rejectedSources": snapshot.rejected_sources.iter().map(rejected_inventory_source).collect::<Vec<_>>(),
        "skillEntities": snapshot.skill_entities.iter().map(skill_entity).collect::<Vec<_>>(),
        "unlinkedMounts": snapshot.unlinked_mounts.iter().map(unlinked_skill_mount).collect::<Vec<_>>(),
        "groups": snapshot.skill_groups.iter().map(skill_dedupe_group).collect::<Vec<_>>(),
        "mcpServers": snapshot.mcp_servers.iter().map(mcp_server_entry).collect::<Vec<_>>(),
    })
}

pub fn inventory_cleanup_plan(plan: &InventoryCleanupPlan) -> Value {
    json!({
        "groups": plan.groups.iter().map(|group| {
            json!({
                "groupId": group.group_id,
                "name": group.name,
                "keptEntryId": group.kept_entry_id,
                "keptPath": group.kept_path,
            })
        }).collect::<Vec<_>>(),
        "removals": plan.removals.iter().map(|removal| {
            json!({
                "entryId": removal.entry_id,
                "groupId": removal.group_id,
                "path": removal.path,
                "kind": removal.kind.as_str(),
                "bytes": removal.bytes,
            })
        }).collect::<Vec<_>>(),
        "skipped": plan.skipped.iter().map(|skipped| {
            json!({
                "entryId": skipped.entry_id,
                "path": skipped.path,
                "reason": skipped.reason,
                "reasonMessage": localized_message(&skipped.reason_message),
            })
        }).collect::<Vec<_>>(),
    })
}

fn inventory_source_summary(source: &InventorySourceSummary) -> Value {
    let mut fields = Map::new();
    fields.insert("sourceId".to_string(), json!(source.source_id));
    fields.insert("clientId".to_string(), json!(source.client_id));
    fields.insert("kind".to_string(), json!(source.kind.as_str()));
    fields.insert("path".to_string(), json!(source.path));
    fields.insert("trust".to_string(), json!(source.trust.as_str()));
    fields.insert("allowsCleanup".to_string(), json!(source.allows_cleanup));
    fields.insert("status".to_string(), json!(source.status.as_str()));
    if let Some(format) = source.format {
        fields.insert("format".to_string(), json!(format.as_str()));
    }
    Value::Object(fields)
}

fn rejected_inventory_source(rejected: &RejectedInventorySource) -> Value {
    json!({
        "clientId": rejected.client_id,
        "kind": rejected.kind.as_str(),
        "rawPath": rejected.raw_path,
        "reason": rejected.reason,
        "reasonMessage": localized_message(&rejected.reason_message),
    })
}

fn skill_entity_key(key: &SkillEntityKey) -> Value {
    json!({
        "volumeId": key.volume_id.min(i64::MAX as u64) as i64,
        "fileId": key.file_id.min(i64::MAX as u64) as i64,
        "fileIdHigh": key.file_id_high.min(i64::MAX as u64) as i64,
    })
}

fn skill_mount(mount: &SkillMount) -> Value {
    json!({
        "entryId": mount.entry_id,
        "sourceId": mount.source_id,
        "clientId": mount.client_id,
        "name": mount.name,
        "path": mount.path,
        "targetPath": mount.target_path,
        "trust": mount.trust.as_str(),
        "allowsCleanup": mount.allows_cleanup,
        "removable": mount.removable,
    })
}

fn unlinked_skill_mount(mount: &UnlinkedSkillMount) -> Value {
    let mut fields = Map::new();
    fields.insert("entryId".to_string(), json!(mount.entry_id));
    fields.insert("sourceId".to_string(), json!(mount.source_id));
    fields.insert("clientId".to_string(), json!(mount.client_id));
    fields.insert("name".to_string(), json!(mount.name));
    fields.insert("path".to_string(), json!(mount.path));
    fields.insert("kind".to_string(), json!(mount.kind.as_str()));
    fields.insert("trust".to_string(), json!(mount.trust.as_str()));
    fields.insert("allowsCleanup".to_string(), json!(mount.allows_cleanup));
    fields.insert("removable".to_string(), json!(mount.removable));
    if let Some(ref target_path) = mount.target_path {
        fields.insert("targetPath".to_string(), json!(target_path));
    }
    Value::Object(fields)
}

fn skill_entity(entity: &SkillEntity) -> Value {
    let mut fields = Map::new();
    fields.insert("entryId".to_string(), json!(entity.entry_id));
    fields.insert("sourceId".to_string(), json!(entity.source_id));
    fields.insert("clientId".to_string(), json!(entity.client_id));
    fields.insert("entityKey".to_string(), skill_entity_key(&entity.entity_key));
    fields.insert("name".to_string(), json!(entity.name));
    fields.insert("path".to_string(), json!(entity.path));
    fields.insert("sizeBytes".to_string(), json!(entity.size_bytes));
    fields.insert("reclaimableBytes".to_string(), json!(entity.reclaimable_bytes));
    fields.insert("sharedBytes".to_string(), json!(entity.shared_bytes));
    fields.insert("fileCount".to_string(), json!(entity.file_count));
    fields.insert("modifiedAt".to_string(), timestamp(entity.modified_at));
    fields.insert("contentHash".to_string(), json!(entity.content_hash));
    fields.insert("trust".to_string(), json!(entity.trust.as_str()));
    fields.insert("allowsCleanup".to_string(), json!(entity.allows_cleanup));
    fields.insert("managedByLock".to_string(), json!(entity.managed_by_lock));
    fields.insert(
        "mounts".to_string(),
        Value::Array(entity.mounts.iter().map(skill_mount).collect()),
    );
    fields.insert(
        "dependentMountCount".to_string(),
        json!(entity.dependent_mount_count),
    );
    fields.insert("depsMissing".to_string(), json!(entity.deps_missing));
    fields.insert("depsUnknown".to_string(), json!(entity.deps_unknown));
    fields.insert("removable".to_string(), json!(entity.removable));
    if let Some(ref description) = entity.description {
        fields.insert("description".to_string(), json!(description));
    }
    if let Some(ref version) = entity.version {
        fields.insert("version".to_string(), json!(version));
    }
    Value::Object(fields)
}

fn skill_dedupe_group(group: &SkillDedupeGroup) -> Value {
    let mut fields = Map::new();
    fields.insert("groupId".to_string(), json!(group.group_id));
    fields.insert("name".to_string(), json!(group.name));
    fields.insert("kind".to_string(), json!(group.kind.as_str()));
    fields.insert("entityIds".to_string(), json!(group.entity_ids));
    fields.insert(
        "removableEntityIds".to_string(),
        json!(group.removable_entity_ids),
    );
    fields.insert(
        "switchedForDependents".to_string(),
        json!(group.switched_for_dependents),
    );
    fields.insert("reclaimableBytes".to_string(), json!(group.reclaimable_bytes));
    if let Some(ref kept_id) = group.kept_entity_id {
        fields.insert("keptEntityId".to_string(), json!(kept_id));
    }
    Value::Object(fields)
}

fn mcp_server_entry(server: &McpServerEntry) -> Value {
    let mut fields = Map::new();
    fields.insert("entryId".to_string(), json!(server.entry_id));
    fields.insert("sourceId".to_string(), json!(server.source_id));
    fields.insert("clientId".to_string(), json!(server.client_id));
    fields.insert("name".to_string(), json!(server.name));
    fields.insert("transport".to_string(), json!(server.transport.as_str()));
    fields.insert("args".to_string(), json!(server.args));
    fields.insert("envKeys".to_string(), json!(server.env_keys));
    fields.insert("headerKeys".to_string(), json!(server.header_keys));
    fields.insert("scope".to_string(), json!(server.scope));
    fields.insert("configPath".to_string(), json!(server.config_path));
    fields.insert("status".to_string(), json!(server.status.as_str()));
    fields.insert(
        "commandOutsidePath".to_string(),
        json!(server.command_outside_path),
    );
    if let Some(ref command) = server.command {
        fields.insert("command".to_string(), json!(command));
    }
    if let Some(ref url) = server.url {
        fields.insert("url".to_string(), json!(url));
    }
    if let Some(ref project_path) = server.project_path {
        fields.insert("projectPath".to_string(), json!(project_path));
    }
    if let Some(ref status_reason) = server.status_reason {
        fields.insert("statusReason".to_string(), json!(status_reason));
    }
    if let Some(ref msg) = server.status_reason_message {
        fields.insert("statusReasonMessage".to_string(), localized_message(msg));
    }
    Value::Object(fields)
}
