# Microsoft Store version

The Store package (MSIX) holds the same `moondrive.exe` as the GitHub installer. At start the app checks whether it
runs from a package (`src-tauri/src/msstore.rs`) and then:

- leaves updating to the Store,
- keeps its data in the package folder, after copying what the GitHub version saved the first time,
- uses a Windows startup task for "Start with Windows",
- gives AI apps the alias `%LOCALAPPDATA%\Microsoft\WindowsApps\moondrive.exe`,
- does not run schedules while the GitHub version is installed as well.

## Releasing

1. Raise the version in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, and add it to `CHANGELOG.md`.
2. Push a tag such as `v2.1.0`. **Release** publishes the installer; **Store package** builds and tests the MSIX.
3. Download `moondrive-store-package` from that run and upload the `.msix` in Partner Center. It is unsigned:
   Microsoft signs it after review.

`identity.json` must hold the three values from Partner Center, Product management, Product identity. They are public.

## Listing

**Privacy policy:** https://ahsan.live/moondrive/privacy/
**Website:** https://ahsan.live/moondrive/
**Category:** Utilities & tools

**Short description:** See what fills your drive, then put it in order.

**Description:**

> Moondrive shows what is taking up space on your PC and helps you tidy it.
>
> See it: scan a folder or a whole drive, then explore it as an orbit map or a treemap, search by name, list the largest files and see what changed since last time.
>
> Clear it: find true duplicates, caches and logs. Remove apps, choose what starts with Windows and update your programs with winget. Deleted files go to the Recycle Bin.
>
> Order it: pick a messy folder and let AI suggest a layout. Nothing moves until you agree, and Undo puts it all back.
>
> Keep it: versioned backups and scans on a schedule, and a log of everything Moondrive changes.
>
> Moondrive only touches the folders you choose. No account is needed.
>
> The AI features use live generative AI and are optional. They need an AI service or a local model of your choice: ChatGPT, Claude, Gemini, OpenRouter, Ollama or LM Studio. Moondrive sends names, sizes and locations of files, never their contents. AI answers can be wrong, so check suggestions before you apply them.

**Tick in the submission:** the product uses live generative AI; it accesses personal information (privacy policy above).

**Why it needs `runFullTrust`:**

> Moondrive is a desktop disk-space and backup app. It needs full trust to scan folders and drives the user chooses, move files to the Recycle Bin, make hard-linked backups, list and uninstall desktop apps, change startup entries the user selects, and run winget to update apps at the user's request.

**Notes for the tester:**

> No account is needed. Choose "Grant a folder", pick any folder, and it is scanned. The AI pages need an AI service or a local model; everything else works without one. The About card links to a page for voluntary tips, opened in the browser. Tips unlock nothing.
