use serde_json::json;
#[cfg(feature = "updater")]
use tauri::menu::MenuItemBuilder;
use tauri::menu::{Menu, MenuBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Runtime};

pub const MENU_EVENT: &str = "menu://action";
pub const CHECK_FOR_UPDATES_MENU_ID: &str = "app.checkForUpdates";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppLocale {
    ZhCn,
    En,
    Ja,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MenuLabels {
    pub check_updates: &'static str,
    pub window: &'static str,
    pub help: &'static str,
    pub about: &'static str,
    pub quit: &'static str,
}

impl AppLocale {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "zh-CN" => Ok(Self::ZhCn),
            "en" => Ok(Self::En),
            "ja" => Ok(Self::Ja),
            other => Err(format!("invalid app locale: {other}")),
        }
    }

    /// Best-effort startup locale from POSIX environment variables before the frontend
    /// reconciles the saved user preference via `set_app_locale`.
    pub fn from_system_env() -> Self {
        for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(value) = std::env::var(var) {
                let normalized = value.trim().to_ascii_lowercase();
                if normalized.starts_with("zh") {
                    return Self::ZhCn;
                }
                if normalized.starts_with("ja") {
                    return Self::Ja;
                }
                if !normalized.is_empty() && normalized != "c" && normalized != "posix" {
                    return Self::En;
                }
            }
        }
        Self::En
    }
}

pub fn menu_labels(locale: AppLocale) -> MenuLabels {
    match locale {
        AppLocale::ZhCn => MenuLabels {
            check_updates: "检查更新…",
            window: "窗口",
            help: "帮助",
            about: "关于 AI Cleaner",
            quit: "退出 AI Cleaner",
        },
        AppLocale::En => MenuLabels {
            check_updates: "Check for Updates…",
            window: "Window",
            help: "Help",
            about: "About AI Cleaner",
            quit: "Quit AI Cleaner",
        },
        AppLocale::Ja => MenuLabels {
            check_updates: "アップデートを確認…",
            edit: "編集",
            window: "ウインドウ",
            help: "ヘルプ",
            about: "AI Cleaner について",
            quit: "AI Cleaner を終了",
        },
    }
}

pub fn build_app_menu<R: Runtime>(app: &AppHandle<R>, locale: AppLocale) -> tauri::Result<Menu<R>> {
    let labels = menu_labels(locale);
    #[cfg(feature = "updater")]
    let check_updates =
        MenuItemBuilder::with_id(CHECK_FOR_UPDATES_MENU_ID, labels.check_updates).build(app)?;

    let window_menu = SubmenuBuilder::new(app, labels.window)
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let mut builder = MenuBuilder::new(app);

    #[cfg(target_os = "macos")]
    {
        let about = PredefinedMenuItem::about(app, Some(labels.about), None)?;
        let app_menu = SubmenuBuilder::new(app, "AI Cleaner").item(&about);
        #[cfg(feature = "updater")]
        let app_menu = app_menu.item(&check_updates);
        let app_menu = app_menu
            .separator()
            .item(&PredefinedMenuItem::services(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, Some(labels.quit))?)
            .build()?;
        builder = builder.item(&app_menu);
    }

    builder = builder.item(&window_menu);

    #[cfg(all(not(target_os = "macos"), feature = "updater"))]
    {
        let help_menu = SubmenuBuilder::new(app, labels.help)
            .item(&check_updates)
            .build()?;
        builder = builder.item(&help_menu);
    }

    builder.build()
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, menu_id: &str) {
    let _ = app.emit(MENU_EVENT, json!({ "action": menu_id }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_locales_strictly() {
        assert_eq!(AppLocale::parse("zh-CN"), Ok(AppLocale::ZhCn));
        assert_eq!(AppLocale::parse("en"), Ok(AppLocale::En));
        assert_eq!(AppLocale::parse("ja"), Ok(AppLocale::Ja));
        for bad in ["", "zh", "en-US", "ja-JP", "system"] {
            assert!(AppLocale::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn returns_localized_menu_labels() {
        let zh = menu_labels(AppLocale::ZhCn);
        assert_eq!(zh.check_updates, "检查更新…");
        assert_eq!(zh.window, "窗口");
        assert_eq!(zh.help, "帮助");
        assert_eq!(zh.about, "关于 AI Cleaner");
        assert_eq!(zh.quit, "退出 AI Cleaner");

        let en = menu_labels(AppLocale::En);
        assert_eq!(en.check_updates, "Check for Updates…");
        assert_eq!(en.window, "Window");
        assert_eq!(en.help, "Help");
        assert_eq!(en.about, "About AI Cleaner");
        assert_eq!(en.quit, "Quit AI Cleaner");

        let ja = menu_labels(AppLocale::Ja);
        assert_eq!(ja.check_updates, "アップデートを確認…");
        assert_eq!(ja.edit, "編集");
        assert_eq!(ja.window, "ウインドウ");
        assert_eq!(ja.help, "ヘルプ");
        assert_eq!(ja.about, "AI Cleaner について");
        assert_eq!(ja.quit, "AI Cleaner を終了");
    }
}
