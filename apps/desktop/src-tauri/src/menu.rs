use serde_json::json;
use tauri::menu::{
    CheckMenuItem, CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, PredefinedMenuItem,
    SubmenuBuilder,
};
use tauri::{AppHandle, Emitter, Manager, Runtime};

pub const MENU_EVENT: &str = "menu://action";

/// Theme choices in registry order: (choice, menu id, label).
pub const THEME_MENU_ENTRIES: [(&str, &str, &str); 4] = [
    ("light", "theme.light", "浅色磨砂"),
    ("dark", "theme.dark", "深色极光"),
    ("system", "theme.system", "跟随系统"),
    ("kiroween", "theme.kiroween", "Kiroween"),
];

/// Checked until the frontend reports the real choice via `set_theme_menu_state`.
pub const DEFAULT_THEME_CHOICE: &str = "system";

/// Maps a frontend theme choice to its native menu id.
pub fn theme_menu_id_for_choice(choice: &str) -> Option<&'static str> {
    THEME_MENU_ENTRIES
        .iter()
        .find(|(c, _, _)| *c == choice)
        .map(|(_, id, _)| *id)
}

/// Maps a native menu id back to its theme choice.
pub fn theme_choice_for_menu_id(menu_id: &str) -> Option<&'static str> {
    THEME_MENU_ENTRIES
        .iter()
        .find(|(_, id, _)| *id == menu_id)
        .map(|(c, _, _)| *c)
}

/// Handles to the theme check items, kept in managed state so the single
/// checked mark can be re-asserted from menu events and commands.
pub struct ThemeMenuItems<R: Runtime> {
    items: Vec<(&'static str, CheckMenuItem<R>)>,
}

impl<R: Runtime> ThemeMenuItems<R> {
    /// Checks exactly the item for `choice` and unchecks the rest.
    pub fn set_checked_choice(&self, choice: &str) -> Result<(), String> {
        let target =
            theme_menu_id_for_choice(choice).ok_or_else(|| format!("未知的主题选项：{choice}"))?;
        for (id, item) in &self.items {
            item.set_checked(*id == target)
                .map_err(|e| format!("无法更新主题菜单：{e}"))?;
        }
        Ok(())
    }
}

pub struct AppMenu<R: Runtime> {
    pub menu: Menu<R>,
    pub theme_items: ThemeMenuItems<R>,
}

pub fn build_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<AppMenu<R>> {
    let scan_start = MenuItemBuilder::with_id("scan.start", "开始 / 重新扫描")
        .accelerator("CmdOrCtrl+R")
        .build(app)?;
    let scan_return = MenuItemBuilder::with_id("scan.return", "返回扫描").build(app)?;
    let custom_add = MenuItemBuilder::with_id("customDirs.openAdd", "添加自定义目录…")
        .accelerator("CmdOrCtrl+Shift+A")
        .build(app)?;
    let nav_history = MenuItemBuilder::with_id("nav.history", "查看清理记录")
        .accelerator("CmdOrCtrl+2")
        .build(app)?;
    let nav_excluded = MenuItemBuilder::with_id("nav.excluded", "查看已排除条目")
        .accelerator("CmdOrCtrl+3")
        .build(app)?;

    let select_recommended =
        MenuItemBuilder::with_id("selection.recommended", "勾选建议清理项").build(app)?;
    let select_all = MenuItemBuilder::with_id("selection.selectAll", "全选可批量勾选项")
        .accelerator("CmdOrCtrl+Alt+A")
        .build(app)?;
    let select_invert =
        MenuItemBuilder::with_id("selection.invert", "反选可批量勾选项").build(app)?;
    let select_clear = MenuItemBuilder::with_id("selection.clear", "清空全部选择").build(app)?;
    let mut theme_items = Vec::with_capacity(THEME_MENU_ENTRIES.len());
    let mut appearance_builder = SubmenuBuilder::new(app, "外观");
    for (choice, id, label) in THEME_MENU_ENTRIES {
        let item = CheckMenuItemBuilder::with_id(id, label)
            .checked(choice == DEFAULT_THEME_CHOICE)
            .build(app)?;
        appearance_builder = appearance_builder.item(&item);
        theme_items.push((id, item));
    }
    let appearance_menu = appearance_builder.build()?;

    let scan_menu = SubmenuBuilder::new(app, "扫描与清理")
        .item(&scan_start)
        .item(&scan_return)
        .item(&custom_add)
        .item(&nav_history)
        .item(&nav_excluded)
        .separator()
        .item(&select_recommended)
        .item(&select_all)
        .item(&select_invert)
        .item(&select_clear)
        .separator()
        .item(&appearance_menu)
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&PredefinedMenuItem::undo(app, None)?)
        .item(&PredefinedMenuItem::redo(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, None)?)
        .item(&PredefinedMenuItem::copy(app, None)?)
        .item(&PredefinedMenuItem::paste(app, None)?)
        .item(&PredefinedMenuItem::select_all(app, None)?)
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "窗口")
        .item(&PredefinedMenuItem::minimize(app, None)?)
        .item(&PredefinedMenuItem::maximize(app, None)?)
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None)?)
        .build()?;

    let mut builder = MenuBuilder::new(app);

    #[cfg(target_os = "macos")]
    {
        let app_menu = SubmenuBuilder::new(app, "AI Cleaner")
            .item(&PredefinedMenuItem::about(app, Some("关于 AI Cleaner"), None)?)
            .separator()
            .item(&PredefinedMenuItem::services(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::hide(app, None)?)
            .item(&PredefinedMenuItem::hide_others(app, None)?)
            .item(&PredefinedMenuItem::show_all(app, None)?)
            .separator()
            .item(&PredefinedMenuItem::quit(app, Some("退出 AI Cleaner"))?)
            .build()?;
        builder = builder.item(&app_menu);
    }

    let menu = builder
        .item(&scan_menu)
        .item(&edit_menu)
        .item(&window_menu)
        .build()?;

    Ok(AppMenu {
        menu,
        theme_items: ThemeMenuItems { items: theme_items },
    })
}

pub fn handle_menu_event<R: Runtime>(app: &AppHandle<R>, menu_id: &str) {
    // CheckMenuItem toggles itself on click, so re-assert a single checked
    // item right away. The frontend then confirms via set_theme_menu_state.
    if let Some(choice) = theme_choice_for_menu_id(menu_id) {
        if let Some(items) = app.try_state::<ThemeMenuItems<R>>() {
            let _ = items.set_checked_choice(choice);
        }
    }
    let _ = app.emit(MENU_EVENT, json!({ "action": menu_id }));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maps_each_choice_to_its_menu_id_and_back() {
        for (choice, id) in [
            ("light", "theme.light"),
            ("dark", "theme.dark"),
            ("system", "theme.system"),
            ("kiroween", "theme.kiroween"),
        ] {
            assert_eq!(theme_menu_id_for_choice(choice), Some(id));
            assert_eq!(theme_choice_for_menu_id(id), Some(choice));
        }
    }
    #[test]
    fn rejects_unknown_choices_and_ids() {
        for bad in ["", "Light", "auto", "theme.light", "kiroween "] {
            assert_eq!(theme_menu_id_for_choice(bad), None);
        }
        assert_eq!(theme_choice_for_menu_id("appearance.cycle"), None);
        assert_eq!(theme_choice_for_menu_id("scan.start"), None);
    }
    #[test]
    fn default_choice_is_system_and_valid() {
        assert_eq!(DEFAULT_THEME_CHOICE, "system");
        assert!(theme_menu_id_for_choice(DEFAULT_THEME_CHOICE).is_some());
    }
}
