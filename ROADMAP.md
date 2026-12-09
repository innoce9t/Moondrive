# Moondrive roadmap

Features planned for future releases. Done items move to the README.

## Shipped in 1.1

- Fast scan, saved scans, scan history and scheduled scans
- Graph, treemap, largest files, search, folder tree
- Duplicates, junk & cache, AI organize (guided, with undo)
- Versioned backups with excludes and schedules
- MCP server, tray / background mode
- **What changed** — compares the current scan with the previous scan of the same folder: net change, new, removed, grown and shrunk items, and a drill-down by folder

## Milestone 1.2 — Watch your drives

- **Storage alerts**: notify when a drive falls below a free-space threshold, or when a folder grows by more than X between scheduled scans (built on What changed and the scheduler).
- **Drive health**: SMART status, temperature, wear (SSD), power-on hours, read/write errors per physical disk (`Get-PhysicalDisk` / `Get-StorageReliabilityCounter`; some counters need admin). A daily check that warns before a disk fails.
- **What changed over time**: pick any two scans from history to compare, not just the last two.

## Milestone 1.3 — Reclaim more space

- **Similar photos**: burst shots, edited copies and resized versions (perceptual hashing), with a keep-the-best picker.
- **Windows cleanup**: Windows Update cache, `Windows.old`, delivery optimisation files, crash dumps, Recycle Bin size (needs admin).
- **Old and forgotten files**: large files not opened in over a year, with archive (move to another drive) or compress actions.

## Milestone 1.4 — Automate

- **Folder rules (auto-tidy)**: e.g. "PDFs in Downloads older than 7 days → Documents/PDFs", run by the scheduler, always previewed and undoable.
- **Move to another drive**: move a big folder (game library, etc.) to another drive and leave a link behind so apps still find it.
- **Restore from backup**: browse a snapshot inside Moondrive and restore single files or folders.

## Later

- **Reports**: export a scan or a comparison as CSV / HTML; compare two drives.
- Cross-platform builds (macOS, Linux).
