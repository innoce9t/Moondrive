//! What differs when Moondrive was installed from the Microsoft Store (MSIX).
//! Windows gives such apps a private copy of new AppData files and of HKCU, the
//! Store does the updating, and sign-in start goes through a StartupTask.

use crate::{apps, proc, util};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use windows::core::HSTRING;
use windows::ApplicationModel::Activation::ActivationKind;
use windows::ApplicationModel::{AppInstance, Package, StartupTask, StartupTaskState};
use windows::Storage::ApplicationData;

/// TaskId in store/AppxManifest.xml.
const TASK: &str = "MoondriveStartup";

/// True for the Store version, false for the GitHub installer.
pub fn is_store() -> bool {
    static STORE: LazyLock<bool> = LazyLock::new(|| {
        // A program started by a packaged app may see that app's identity, so
        // also check that this very file lives in the package.
        let root = Package::Current().and_then(|p| p.InstalledPath()).map(|p| p.to_string());
        match (root, std::env::current_exe()) {
            (Ok(root), Ok(exe)) => util::is_inside(&exe.to_string_lossy(), &root),
            _ => false,
        }
    });
    *STORE
}

/// The package's own folder. The first run copies over what the GitHub version saved.
pub fn data_dir() -> Option<PathBuf> {
    static DIR: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
        if !is_store() {
            return None;
        }
        let dir = PathBuf::from(ApplicationData::Current().ok()?.LocalFolder().ok()?.Path().ok()?.to_string()).join("moondrive");
        if !dir.exists() {
            import(&util::env_dir("APPDATA", "AppData\\Roaming").join("moondrive"), &dir);
        }
        Some(dir)
    });
    DIR.clone()
}

fn import(from: &Path, to: &Path) {
    let _ = fs::create_dir_all(to.join("scan-cache"));
    for name in ["moondrive-settings.json", "activity-log.jsonl"] {
        let _ = fs::copy(from.join(name), to.join(name));
    }
    for file in fs::read_dir(from.join("scan-cache")).into_iter().flatten().flatten() {
        let _ = fs::copy(file.path(), to.join("scan-cache").join(file.file_name()));
    }
}

/// Is the GitHub version installed as well? Then its schedules have priority.
pub fn other_copy() -> bool {
    is_store() && apps::list_installed().iter().any(|a| a.name == "Moondrive" || a.name.starts_with("Moondrive "))
}

/// The Store version can't be given `--hidden`, but Windows says why it was started.
pub fn started_at_sign_in() -> bool {
    is_store() && AppInstance::GetActivatedEventArgs().and_then(|a| a.Kind()).is_ok_and(|k| k == ActivationKind::StartupTask)
}

pub fn set_start_with_windows(on: bool) -> Result<(), String> {
    let change = || -> windows::core::Result<bool> {
        let task = StartupTask::GetAsync(&HSTRING::from(TASK))?.join()?;
        if !on {
            task.Disable()?;
            return Ok(true);
        }
        let state = task.RequestEnableAsync()?.join()?;
        Ok(state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy)
    };
    match change() {
        Ok(true) => Ok(()),
        Ok(false) => Err("Windows has this switched off. Turn Moondrive on in Settings, Apps, Startup.".into()),
        Err(e) => Err(e.message()),
    }
}

/// Other programs can't run files inside a package; they use its alias.
pub fn alias() -> PathBuf {
    util::env_dir("LOCALAPPDATA", "AppData\\Local").join("Microsoft\\WindowsApps\\moondrive.exe")
}

/// Set a binary HKCU value through reg.exe, which Windows runs outside the
/// package, so the change reaches the real registry.
pub fn set_user_binary(path: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let mut c = proc::command("reg.exe");
    c.args(["add", &format!("HKCU\\{path}"), "/v", name, "/t", "REG_BINARY", "/d", &util::hex(bytes), "/f"]);
    let out = proc::run(c, 20);
    if out.code == 0 {
        Ok(())
    } else {
        Err(out.stderr.trim().to_string())
    }
}
