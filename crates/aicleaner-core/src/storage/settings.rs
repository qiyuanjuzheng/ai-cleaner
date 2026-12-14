use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

use crate::storage::client_pack_store::ClientPackValidation;
use crate::storage::io::{CoreStorageError, CoreStorageIO};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppearanceMode {
    Light,
    Dark,
    #[default]
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThemeId {
    #[default]
    Default,
    Kiroween,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
pub enum LanguagePreference {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    ZhCn,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "ja")]
    Ja,
}

/// Persisted sidecar settings (`settings.json`), 1:1 port of Swift `SidecarSettings`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SidecarSettings {
    pub appearance_mode: AppearanceMode,
    pub theme_id: ThemeId,
    pub seasonal_prompt_year: Option<i32>,
    pub language: LanguagePreference,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub disabled_built_in_client_ids: Vec<String>,
}

impl Default for SidecarSettings {
    fn default() -> Self {
        Self::new(AppearanceMode::System)
    }
}

impl SidecarSettings {
    pub fn new(appearance_mode: AppearanceMode) -> Self {
        Self {
            appearance_mode,
            theme_id: ThemeId::Default,
            seasonal_prompt_year: None,
            language: LanguagePreference::System,
            disabled_built_in_client_ids: Vec::new(),
        }
    }

    pub fn normalize_disabled_client_ids(ids: &[String]) -> Vec<String> {
        let set: BTreeSet<String> = ids
            .iter()
            .filter(|id| ClientPackValidation::is_valid_plugin_id(id))
            .cloned()
            .collect();
        set.into_iter().collect()
    }
}

/// Lenient file decoding matching Swift `SidecarSettings.init(from:)`:
/// missing/unknown `themeId` -> `Default`, missing `seasonalPromptYear` -> `None`,
/// missing/unknown `language` -> `System`, missing/invalid `disabledBuiltInClientIds` -> `[]`.
impl<'de> Deserialize<'de> for SidecarSettings {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let obj = match Value::deserialize(deserializer)? {
            Value::Object(map) => map,
            _ => return Err(serde::de::Error::custom("expected settings JSON object")),
        };

        let appearance_val = obj
            .get("appearanceMode")
            .ok_or_else(|| serde::de::Error::missing_field("appearanceMode"))?;
        let appearance_mode: AppearanceMode =
            serde_json::from_value(appearance_val.clone()).map_err(serde::de::Error::custom)?;

        let theme_id = obj
            .get("themeId")
            .and_then(Value::as_str)
            .and_then(|s| match s {
                "default" => Some(ThemeId::Default),
                "kiroween" => Some(ThemeId::Kiroween),
                _ => None,
            })
            .unwrap_or(ThemeId::Default);

        let seasonal_prompt_year = obj
            .get("seasonalPromptYear")
            .and_then(Value::as_i64)
            .and_then(|v| i32::try_from(v).ok());

        let language = obj
            .get("language")
            .and_then(Value::as_str)
            .and_then(|s| match s {
                "system" => Some(LanguagePreference::System),
                "zh-CN" => Some(LanguagePreference::ZhCn),
                "en" => Some(LanguagePreference::En),
                "ja" => Some(LanguagePreference::Ja),
                _ => None,
            })
            .unwrap_or(LanguagePreference::System);

        let raw_disabled = obj
            .get("disabledBuiltInClientIds")
            .and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok())
            .unwrap_or_default();

        Ok(Self {
            appearance_mode,
            theme_id,
            seasonal_prompt_year,
            language,
            disabled_built_in_client_ids: Self::normalize_disabled_client_ids(&raw_disabled),
        })
    }
}

#[derive(Default)]
pub struct SettingsPatch {
    pub appearance_mode: Option<AppearanceMode>,
    pub theme_id: Option<ThemeId>,
    pub seasonal_prompt_year: Option<i32>,
    pub language: Option<LanguagePreference>,
    pub disabled_built_in_client_ids: Option<Vec<String>>,
}

/// Persistent `settings.json` store (1:1 port of Swift `SettingsStore`).
#[derive(Debug, Clone)]
pub struct SettingsStore {
    path: PathBuf,
    use_legacy_macos_appearance: bool,
}

impl SettingsStore {
    pub fn new(directory: &Path) -> Self {
        Self {
            path: directory.join("settings.json"),
            use_legacy_macos_appearance: false,
        }
    }

    /// Enables one-time migration from legacy macOS v1 UserDefaults (`com.qiyuanjuzheng.ai-cleaner`)
    /// when `settings.json` does not exist yet (mirrors Swift `SettingsStore.installedAppearance`).
    pub fn with_legacy_macos_appearance(mut self) -> Self {
        self.use_legacy_macos_appearance = true;
        self
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<SidecarSettings, CoreStorageError> {
        let use_legacy = self.use_legacy_macos_appearance;
        self.load_with_legacy(|| {
            if use_legacy {
                Self::installed_macos_appearance()
            } else {
                None
            }
        })
    }

    /// Reads the legacy macOS v1 UserDefaults appearance preference, if set.
    #[cfg(target_os = "macos")]
    pub fn installed_macos_appearance() -> Option<AppearanceMode> {
        use std::ffi::{c_char, c_void, CStr};

        const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

        #[link(name = "CoreFoundation", kind = "framework")]
        extern "C" {
            fn CFStringCreateWithCString(
                alloc: *const c_void,
                c_str: *const c_char,
                encoding: u32,
            ) -> *const c_void;
            fn CFPreferencesCopyAppValue(
                key: *const c_void,
                application_id: *const c_void,
            ) -> *const c_void;
            fn CFGetTypeID(cf: *const c_void) -> usize;
            fn CFStringGetTypeID() -> usize;
            fn CFStringGetCString(
                the_string: *const c_void,
                buffer: *mut c_char,
                buffer_size: isize,
                encoding: u32,
            ) -> u8;
            fn CFRelease(cf: *const c_void);
        }

        unsafe {
            let key = CFStringCreateWithCString(
                std::ptr::null(),
                c"aiCleaner.appearanceMode.v2".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            );
            let app_id = CFStringCreateWithCString(
                std::ptr::null(),
                c"com.qiyuanjuzheng.ai-cleaner".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            );
            if key.is_null() || app_id.is_null() {
                if !key.is_null() {
                    CFRelease(key);
                }
                if !app_id.is_null() {
                    CFRelease(app_id);
                }
                return None;
            }
            let val = CFPreferencesCopyAppValue(key, app_id);
            CFRelease(key);
            CFRelease(app_id);
            if val.is_null() {
                return None;
            }
            let parsed = if CFGetTypeID(val) == CFStringGetTypeID() {
                let mut buf = [0u8; 128];
                let ok = CFStringGetCString(
                    val,
                    buf.as_mut_ptr().cast::<c_char>(),
                    buf.len() as isize,
                    K_CF_STRING_ENCODING_UTF8,
                );
                if ok != 0 {
                    CStr::from_ptr(buf.as_ptr().cast::<c_char>())
                        .to_str()
                        .ok()
                        .and_then(|s| match s {
                            "浅色磨砂" => Some(AppearanceMode::Light),
                            "深色极光" => Some(AppearanceMode::Dark),
                            "跟随系统" => Some(AppearanceMode::System),
                            _ => None,
                        })
                } else {
                    None
                }
            } else {
                None
            };
            CFRelease(val);
            parsed
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn installed_macos_appearance() -> Option<AppearanceMode> {
        None
    }

    pub fn load_with_legacy(
        &self,
        legacy_appearance: impl FnOnce() -> Option<AppearanceMode>,
    ) -> Result<SidecarSettings, CoreStorageError> {
        if let Some(saved) = CoreStorageIO::read_json::<SidecarSettings>(&self.path, true)? {
            return Ok(saved);
        }
        let legacy = legacy_appearance();
        let settings = SidecarSettings::new(legacy.unwrap_or(AppearanceMode::System));
        if legacy.is_some() {
            self.save(&settings)?;
        }
        Ok(settings)
    }

    pub fn update(&self, patch: SettingsPatch) -> Result<SidecarSettings, CoreStorageError> {
        let mut settings = self.load()?;
        if let Some(mode) = patch.appearance_mode {
            settings.appearance_mode = mode;
        }
        if let Some(theme) = patch.theme_id {
            settings.theme_id = theme;
        }
        if let Some(year) = patch.seasonal_prompt_year {
            settings.seasonal_prompt_year = Some(year);
        }
        if let Some(lang) = patch.language {
            settings.language = lang;
        }
        if let Some(disabled) = patch.disabled_built_in_client_ids {
            settings.disabled_built_in_client_ids =
                SidecarSettings::normalize_disabled_client_ids(&disabled);
        }
        self.save(&settings)?;
        Ok(settings)
    }

    pub fn set_built_in_client_enabled(
        &self,
        client_id: &str,
        enabled: bool,
    ) -> Result<SidecarSettings, CoreStorageError> {
        let mut settings = self.load()?;
        let mut disabled: BTreeSet<String> = settings
            .disabled_built_in_client_ids
            .iter()
            .cloned()
            .collect();
        if enabled {
            disabled.remove(client_id);
        } else {
            disabled.insert(client_id.to_string());
        }
        let raw: Vec<String> = disabled.into_iter().collect();
        settings.disabled_built_in_client_ids = SidecarSettings::normalize_disabled_client_ids(&raw);
        self.save(&settings)?;
        Ok(settings)
    }

    pub fn set_appearance(&self, mode: AppearanceMode) -> Result<SidecarSettings, CoreStorageError> {
        self.update(SettingsPatch {
            appearance_mode: Some(mode),
            ..Default::default()
        })
    }

    pub fn save(&self, settings: &SidecarSettings) -> Result<(), CoreStorageError> {
        CoreStorageIO::write_json_compact(settings, &self.path)
    }
}
