# dsh-conversation-cleaner

[中文文档](./README_ZH.md)

A native [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) plugin that adds **permanent conversation deletion** directly inside the sidebar session `...` menu — filling the gap where official DSH only provides **Archive**.

## Features

- **Native Context Menu Entry**: Adds **"Delete Conversation..."** (`danger` red styling with trash icon) directly beneath **"Archive Conversation"** in the sidebar session `...` menu.
- **Interactive Cleanup Modal**: Inspects the selected conversation (and all descendant subagent sessions) and organizes associated data into clean, default-collapsed accordion sections before deleting:
  - **Session Logs & Cache (Required)**: Removes the physical session directory (`~/.dsh/sessions/.../<sessionId>`), descendant subagent directories, and projection cache (`~/.dsh/storages/session_projcache/sessions/...`).
  - **User-Uploaded Attachments (Optional)**: Detects images and files sent by the user in `user/message` events (`~/.dsh/attachments/v1/...`), cross-checking all other conversations so shared attachments are marked and unchecked by default.
  - **AI / Subagent Media Cache (Optional)**: Separately lists internal preview images cached in `~/.dsh/attachments/v1/...` by tool calls or subagents (cleaning them does not delete original files in your workspace).
  - **Generated Files & Folders (Optional)**: Scans tool calls in the session and subagent logs for existing files/folders created on disk, with per-item selection and size estimation.
  - **Bound Workspace / CWD (Optional, High-Risk Opt-In)**: Unchecked by default; displays whether it is the default workspace, how many other independent conversations share the directory, sample conversation titles, and a red caution warning.
- **Quick Preview (`Ctrl+Click` / Open)**: Hold `Ctrl` (`Cmd` on macOS) and click any item—or click **Open** next to its size—to preview attachments, generated files, or open folders directly in your OS viewer (executable files are safely revealed in Explorer/Finder instead of launched).
- **Safe by Default**:
  - Defaults to **Move to Recycle Bin / Trash** (recoverable via OS trash on Windows, macOS, and Linux), with an option for **Permanent Delete**.
  - Server-side path verification prevents arbitrary path deletion or removal of OS/home/`DSH_HOME` roots.
  - Automatically stops active turns/jobs/subagents after confirmation and prunes stale `archivedSessionIds` entries on startup.

## Installation

### Via DSH Plugin Marketplace (`dshmarket`)
Search for `dsh-conversation-cleaner` in **Settings → Plugin Market** and click **Install**.

### Via DSH CLI
```bash
# From npm (after publishing)
dsh plugin --profile desktop add dsh-conversation-cleaner

# Or directly from GitHub
dsh plugin --profile desktop add github:Gauss-long/dsh-conversation-cleaner
```

Restart DeepSeek Harness after installation.

## Development & Build

```bash
npm install
npm run check   # typecheck + build + vitest
```

### Testing Locally in DeepSeek Harness Desktop
Use the helper script to link your local build into your DSH desktop profile (`~/.dsh/profiles/desktop`) or remove it when finished:

```powershell
# Link local plugin into desktop profile
.\scripts\dev-link.ps1 -Action link

# Unlink local plugin
.\scripts\dev-link.ps1 -Action unlink
```

## Publishing to GitHub & Official/Community DSH Marketplace

1. Push this repository to GitHub (`https://github.com/Gauss-long/dsh-conversation-cleaner`) and add the **`dsh-plugin`** repository topic.
2. Publish the package to npm (and optionally attach the prebuilt `.tgz` from `npm pack` to a GitHub Release for build-free installation):
   ```bash
   npm publish --access public
   ```
3. Submit a PR adding your plugin entry to **[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)** so it appears in `dshmarket` and the official catalog (usually synced within 24 hours).

## License

[MIT](./LICENSE)
