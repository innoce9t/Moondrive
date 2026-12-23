use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn ms_of(t: std::io::Result<SystemTime>) -> f64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Like Node's path.resolve: absolute, `\` separators, no `.`/`..`, and no
/// trailing separator except on a drive root. The sandbox gate relies on this.
pub fn resolve(p: &str) -> String {
    let path = Path::new(p);
    let abs = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}

pub fn join(parent: &str, name: &str) -> String {
    if parent.ends_with('\\') || parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}\\{name}")
    }
}

pub fn basename(p: &str) -> String {
    Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string())
}

pub fn dirname(p: &str) -> String {
    Path::new(p).parent().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string())
}

/// Case-insensitive "is `child` equal to or inside `parent`" for resolved paths.
pub fn is_inside(child: &str, parent: &str) -> bool {
    let c = resolve(child).to_lowercase();
    let p = resolve(parent).to_lowercase();
    c == p || c.starts_with(&with_sep(&p))
}

pub fn with_sep(p: &str) -> String {
    if p.ends_with('\\') {
        p.to_string()
    } else {
        format!("{p}\\")
    }
}

pub fn home() -> String {
    std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into())
}

pub fn env_dir(var: &str, fallback: &str) -> PathBuf {
    std::env::var_os(var).map(PathBuf::from).unwrap_or_else(|| Path::new(&home()).join(fallback))
}

/// Where settings, saved scans and the activity log live. Same folder as the
/// Electron app, so existing data carries over.
pub fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("MOONDRIVE_USER_DATA") {
        return PathBuf::from(d);
    }
    crate::msstore::data_dir().unwrap_or_else(|| env_dir("APPDATA", "AppData\\Roaming").join("moondrive"))
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    getrandom::getrandom(&mut b).expect("system random source");
    b
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Delete a folder, clearing read-only flags if they get in the way.
pub fn remove_tree(p: &Path) -> std::io::Result<()> {
    if std::fs::remove_dir_all(p).is_ok() {
        return Ok(());
    }
    clear_readonly(p);
    std::fs::remove_dir_all(p)
}

#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly(p: &Path) {
    let Ok(meta) = std::fs::symlink_metadata(p) else { return };
    if meta.permissions().readonly() {
        let mut perm = meta.permissions();
        perm.set_readonly(false);
        let _ = std::fs::set_permissions(p, perm);
    }
    if meta.is_dir() {
        if let Ok(rd) = std::fs::read_dir(p) {
            for e in rd.flatten() {
                clear_readonly(&e.path());
            }
        }
    }
}
