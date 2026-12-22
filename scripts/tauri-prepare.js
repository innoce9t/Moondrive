// The Tauri CLI wants the interface folder to exist before build.rs fills it.
require('fs').mkdirSync(require('path').join(__dirname, '..', 'src-tauri', 'dist'), { recursive: true });
