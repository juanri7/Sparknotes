# Spark export format (CAP-16 / FR-36)

Version: **1** (`formatVersion: 1`, `EXPORT_FORMAT_VERSION` in
`core/src/export.ts` and `host/tauri/src-tauri/src/export.rs`).

An export is a directory with this layout:

```
<export>/
  manifest.json
  notes/
    <stem>-<shortid>.md
    …
  assets/              # present only when exported notes carry attachments
    <ulid>.<ext>
    …
```

## Notes: Markdown + YAML frontmatter

One file per note. Filename: sanitized title stem (lowercase, spaces →
dashes, max 80 chars) + `-` + last 6 chars of the note id, `.md` extension.
The id suffix disambiguates notes with identical titles.

File content:

```markdown
---
id: 01J00000000000000000000001
title: "Meeting notes: Q4 planning"
createdAt: 2026-09-01T10:00:00.000Z
updatedAt: 2026-09-30T14:00:00.000Z
rev: 3
tags: [work, planning]
legacyId: legacy-12345
meta:
  source: "capture"
  score: 0.5
---

# Q4

- ship it
```

Frontmatter fields:

| Field       | Required | Notes                                                         |
| ----------- | -------- | ------------------------------------------------------------- |
| `id`        | yes      | Stable note id (ULID). Import matches on this — no duplicates |
| `title`     | yes      | Note title                                                    |
| `createdAt` | yes      | RFC-3339 UTC                                                  |
| `updatedAt` | yes      | RFC-3339 UTC                                                  |
| `rev`       | yes      | Integer revision (conflict resolution)                        |
| `tags`      | no       | YAML flow list; `[]` when empty                               |
| `legacyId`  | no       | Carry-over id from the old app (SM-5)                         |
| `meta`      | no       | Schemaless key/value map; values are JSON-encoded scalars     |

String values are double-quoted when they would otherwise be ambiguous in
YAML (leading/trailing whitespace, `:`, `#`, newlines, or values that look
like booleans/numbers). The body is everything after the closing `---`,
with exactly one trailing newline normalized on import.

## manifest.json

```json
{
  "formatVersion": 1,
  "exportedAt": "2026-09-30T19:00:00.000Z",
  "noteCount": 42,
  "notesDir": "notes",
  "assetsDir": "assets",
  "settings": {},
  "chat": [],
  "secretsExported": false
}
```

- `assetsDir` (optional, additive): present (`"assets"`) when exported notes
  reference local image attachments. Each blob is copied to
  `assets/<ulid>.<ext>` (`png`, `jpg`, `webp`, `gif`), and Markdown bodies
  rewrite `neutron-asset://<ulid>` → `../assets/<ulid>.<ext>` on export (and
  back to `neutron-asset://<ulid>` on import). Exports without attachments omit
  `assetsDir` and `assets/` for full v1 compatibility.

- `settings`: non-secret app settings snapshot. Provider entries carry
  `hasKey: true/false` — never the key itself.
- `chat`: chat conversations with their messages (no secrets).
- `secretsExported: false` is an explicit declaration. **BYOK API keys and
  the GitHub PAT are never exported** — they live in the OS credential
  store and must be re-entered on the new machine.

## Import semantics

- `export.import { srcDir, dryRun }` reads `manifest.json`, validates
  `formatVersion` (must equal 1), and refuses manifests that declare
  `secretsExported: true`.
- Each `.md` file under `notesDir` is parsed; any parse failure aborts the
  import with an error (no partial import).
- Notes match by `id`. A note is **skipped** when a note with the same id
  exists at equal-or-newer `rev`; otherwise it is written (upsert).
  Re-importing the same export is a no-op.
- `dryRun: true` validates the directory and reports `notesFound` without
  writing anything.

## Commands

- `export.run { destDir }` → `{ manifestPath, noteCount, fileCount }`
- `export.import { srcDir, dryRun }` → `{ dryRun, notesFound, imported,
skipped, errors[] }`

Golden round-trip tests pin the format in `core/src/export.test.ts`:
serialize → parse must be lossless, including YAML-hostile titles, tags,
and bodies.
