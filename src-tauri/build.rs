use std::{fs, path::Path};

/// The UI is the same HTML/CSS/JS the Electron app uses. Copy it (plus GSAP and
/// the icon) into `dist/`, swapping Electron's preload for `bridge.js`.
fn main() {
    let ui = Path::new("../src/renderer");
    let out = Path::new("dist");
    fs::create_dir_all(out.join("vendor")).unwrap();
    for entry in fs::read_dir(ui).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), out.join(entry.file_name())).unwrap();
    }
    fs::copy("../node_modules/gsap/dist/gsap.min.js", out.join("vendor/gsap.min.js"))
        .expect("run `npm install` first (GSAP is missing)");
    fs::copy("../assets/icon.svg", out.join("vendor/icon.svg")).unwrap();
    fs::copy("bridge.js", out.join("bridge.js")).unwrap();
    fs::copy("ai-ui.js", out.join("ai-ui.js")).unwrap();
    fs::copy("../CHANGELOG.md", out.join("CHANGELOG.md")).unwrap();

    let html = fs::read_to_string(ui.join("index.html")).unwrap();
    let html = html
        .replace("../../node_modules/gsap/dist/gsap.min.js", "vendor/gsap.min.js")
        .replace("../../assets/icon.svg", "vendor/icon.svg")
        .replace("font-src 'self';", "font-src 'self'; connect-src 'self' ipc: http://ipc.localhost;")
        .replace("</body>", "  <script src=\"ai-ui.js\"></script>\n</body>")
        .replace("<script src=\"vendor/gsap.min.js\">", "<script src=\"bridge.js\"></script>\n  <script src=\"vendor/gsap.min.js\">");
    fs::write(out.join("index.html"), html).unwrap();

    println!("cargo:rerun-if-changed=../src/renderer");
    println!("cargo:rerun-if-changed=bridge.js");
    // Refill the folder if it was emptied.
    println!("cargo:rerun-if-changed=dist/index.html");
    println!("cargo:rerun-if-changed=ai-ui.js");
    println!("cargo:rerun-if-changed=../CHANGELOG.md");
    tauri_build::build();
}
