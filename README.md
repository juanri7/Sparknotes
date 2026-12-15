<p align="center">
  <img src=".github/readme/capture.gif" width="720" alt="The capture window over a desktop. Mur listens while a note is typed, Ctrl+Enter is pressed, and the word Saved appears with Mur dropping in as its full stop.">
</p>

# Spark

Spark is a quick-capture notes app for macOS and Windows. Press one key in any app, type the thought, save it, and you're back where you were. Your notes are stored on your computer. There's no account and no cloud copy.

## What's in it

- **Quick capture.** A global hotkey opens a small capture window from any app: F2 on Windows, ⌘F2 on a Mac. Type, then press Ctrl+Enter (⌘+Enter on a Mac) to save, or Esc to close. You can paste images into it too. If the key is taken, pick another one in Settings.
- **Inbox.** Every note lands here, grouped by day. Give notes a color, search them with `/`, and open one in the editor.
- **Actions.** Turn any line of a note into an action with the **+ Action** button at the end of the line, give it a due date, and tick it off. Actions are grouped into Overdue, Due soon, Later and No date; finished ones move to Completed. Press G then A to open them.
- **Editor.** Notes are Markdown with a rich editor on top: headings, lists, and images you paste or drag in. Type `#` for a tag or `@` to mention a person or another note, then open a tag or mention to see every note that uses it.
- **Mur.** A small sticker companion that keeps you company while you capture. Each note earns a point and each finished action earns five. Points raise your level and unlock things for Mur to wear from the Collection, and finishing an Edition pins a medal on Mur. Click Mur at the top of the left rail, or press G then M, to dress Mur and see every Edition. On Windows, Share copies a GIF card of Mur that you can paste into a chat or an email.
- **Settings.** General, Appearance (text size, density, light or dark), Colors, Companion, Shortcuts, and Data and storage.
- **Export.** Writes all your notes to a folder of plain Markdown files.

⌘K (Ctrl+K on Windows) opens a command palette with every command and its shortcut. Deleted notes wait in Recently Deleted until you restore them or clear them for good.

## Download

Get the latest version from [Releases](https://github.com/juanri7/Sparknotes/releases/latest): the `.dmg` for macOS on Apple silicon, or the `.exe` installer for Windows x64.

The builds aren't code-signed yet, so your system warns you the first time:

- **Windows:** SmartScreen shows "Windows protected your PC". Click **More info**, then **Run anyway**.
- **macOS:** drag Spark to Applications and open it. When macOS says it can't verify the developer, click **Done**, then go to **System Settings → Privacy & Security** and click **Open Anyway**. If macOS instead says Spark "is damaged", run `xattr -dr com.apple.quarantine /Applications/Spark.app` in Terminal and open it again.

Spark lives in the system tray on Windows and in the menu bar on a Mac.

## Your data

Spark keeps your notes and settings in one folder:

- Windows: `%APPDATA%\com.spark.neutron`
- macOS: `~/Library/Application Support/com.spark.neutron`

Spark has no account, and your notes never leave your computer. The one thing it fetches is its update feed from GitHub Pages: two minutes after launch, then every six hours. New versions show up in Settings → General, and nothing installs until you click.

Settings → Data and storage → Export writes every note as a plain Markdown file with YAML frontmatter, plus your images. The format is documented in [`neutron/EXPORT-FORMAT.md`](neutron/EXPORT-FORMAT.md).

## Build from source

You need:

- Node 20 or later
- pnpm 10.34.6 on your `PATH` (`npm install -g pnpm@10.34.6`). The Tauri build calls `pnpm` itself.
- Rust, pinned by [`rust-toolchain.toml`](rust-toolchain.toml). rustup installs the right version the first time you run cargo in the repo; if it doesn't, run `rustup toolchain install`.
- The [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform

```sh
cd neutron
pnpm install
pnpm check                                # types, lint, boundaries, tests, formatting
pnpm --filter @neutron/host-tauri dev     # run the app
pnpm --filter @neutron/host-tauri build   # build the installer (builds the UI first)
```

The Rust host's checks are `pnpm rust:fmt`, `pnpm rust:clippy` and `pnpm rust:test`. [`neutron/README.md`](neutron/README.md) covers the code layout and the dependency rules.

## Contributing

Found a bug or have an idea? Open an issue or a pull request on [Sparknotes](https://github.com/juanri7/Sparknotes).

## License

MIT. See [`LICENSE`](LICENSE).
