# My GPT Archive

A private, local-first personal AI conversation archive for importing, reading, searching, virtually merging, annotating, and exporting AI chatbot histories.

## Architecture & Platform Notes

- **Stack**: Node.js (v22.23+), TypeScript, Express, built-in `node:sqlite` (with WAL journaling & FTS5 full-text search), React, Vite, and Tailwind CSS.
- **Why Node.js + `node:sqlite` instead of Python/Flask**: The AI Studio Build runtime provisions Node.js 22 and Vite. Using Node's native `node:sqlite` (`DatabaseSync`) provides the exact same local-first relational SQLite + FTS5 persistence model as Python/Flask/SQLite without requiring a separate Python runtime or C++ native addon compilation. The entire project can be exported and run locally offline on Windows, macOS, or Linux.
- **Zero Mandatory Cloud / API Keys**: Core archive import, reading, search, merging, notes, projects/folders, export, backup/restore, and deterministic Knowledge Library extraction operate 100% locally with no account, subscription, or API key.

## Where Data & Attachments Are Stored

All data is persisted locally on disk relative to the project root:

- **SQLite Database**: `./data/archive.sqlite` (WAL mode; contains conversations, preserved `raw_json`, branching message trees, version histories, projects, nested folders, tags, virtual merges, notes, knowledge pages, and FTS5 search indexes)
- **Extracted Attachments**: `./data/attachments/<conversation-id>/` (images and uploaded files extracted from ChatGPT export ZIPs)
- **Pre-Restore Safety Snapshots**: `./data/archive.pre-restore-<timestamp>.sqlite` (created automatically before restoring a backup ZIP)

## Data-Loss Safeguards

1. **Read-Only Imported Records**: External imported conversations (`is_external = 1`) cannot be overwritten directly; users create editable copies (`cloned_from_id`) with full `message_versions` history.
2. **Non-Destructive Virtual Merges**: Merging conversations creates a sequence in `merges` / `merge_items` without altering or deleting source conversations. Dissolving a merge only removes the virtual collection.
3. **Soft Trash & Confirmed Permanent Delete**: Deleting moves items to Trash; permanent deletion requires explicit confirmation.
4. **Full Archive Backup & Restore**: Download a complete `.zip` backup containing `archive.sqlite`, `archive_export.json`, `manifest.json`, and all `attachments/`.

## Running Locally & Windows Desktop Launch

### Prerequisites
- Node.js **22.14+** (includes `node:sqlite` and native TypeScript stripping)

### Quick Start (Command Line)
```bash
npm install
npm run build
npm start
```
Then open `http://localhost:3000`.

For development mode with Vite middleware:
```bash
npm run dev
```

### Windows One-Click Launcher & Desktop Shortcut
1. Double-click `start-my-gpt-archive.bat` — automatically installs dependencies on first run, builds the frontend if needed, starts the local server on port 3000, and opens `http://localhost:3000` in your default browser.
2. Right-click `create-desktop-shortcut.ps1` → **Run with PowerShell** to add a **My GPT Archive** shortcut directly to your Windows Desktop.
3. To cleanly flush SQLite WAL logs and stop the local server, click **Settings → Windows Desktop Launch → Stop Local Server** in the UI or close the launcher window.

## Supported Import & Export Formats

- **Import**: ChatGPT official export `.zip` (with `conversations.json`, branching `mapping` trees, and embedded attachments), `.json` (ChatGPT, Claude, Gemini, Archive JSON), `.md`, and `.txt` transcripts with two-step duplicate detection.
- **Export**: JSON, Markdown (`.md`), Plain Text (`.txt`), CSV (`.csv`), Notion-compatible `.zip` (hierarchical project/folder directories, Markdown files, organized `attachments/`), and Full SQLite Backup `.zip`.
