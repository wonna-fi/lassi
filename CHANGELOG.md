# Changelog

## Unreleased

## 0.1.0-alpha.10

### Added

- Set `jira.rateLimit.requestsPerMinute` to share a local Jira request allowance across
  Lassi processes. A workspace can opt in or tighten a personal limit. `burst` defaults to 3
  and `maxWaitMs` to 2000 per request. If the wait would be longer, Lassi reports a local
  429 with `retryAfterMs`. Check partial results before retrying a multi-step write.

### Upgrading

Requires Node.js 24 or newer. Run `npm install -g @wonna/lassi@alpha` to update.
Rate limiting is off by default. Configure it in your personal or workspace `.lassi.json`.

## 0.1.0-alpha.9

### Added

- `lassi jira issue label add <KEY> <LABEL...>` and
  `lassi jira issue label remove <KEY> <LABEL...>` change selected labels while preserving the
  others. Labels are case-sensitive; already-present additions and already-absent removals
  are no-ops. Both commands support dry-run and read-only safeguards.

### Fixed

- Updated Azure Identity, Zod, Vitest and their dependencies to clear reported npm audit findings.
- Jira Markdown writes insert a standalone `&nbsp;` paragraph before headings that follow
  content, improving spacing in Jira. Set `jira.headingSpacers` to `false` in global or workspace
  configuration to opt out. Reading normalizes those spacers out of Markdown, including repeated
  spacers, so they do not accumulate when editing. Existing issues change only when written.

### Upgrading

Requires Node.js 24 or newer. Run `npm install -g @wonna/lassi@alpha` to update.
Refresh the Jira skill with `lassi skills install --only jira`, using your original target options,
for guidance on the label commands. Back up and review customized skills before using `--force`.
No persisted-data migration or bulk rewrite of Jira issues is required.

## 0.1.0-alpha.8

### Breaking changes

- Jira custom fields are read-only unless their `jira.fields` entry marks them editable:
  `"team": { "id": "customfield_10030", "editable": true }`. This includes aliases written as a
  plain string. Read-only aliases and unaliased custom fields move from the top level of working
  files to `readonly`. `lassi jira issue update` refuses a read-only field, from a working file or
  from `--field`, before sending anything (exit 2).
- When update already has the issue's edit metadata, it refuses a field Jira does not offer for
  editing (exit 5) instead of sending a request Jira would reject.

### Added

- `jira.fields` entries take `format: "wiki"` to show a field's Jira wiki markup as Markdown, and
  `exclude: true` to leave a field out of working files, issue output and exports.
- `lassi jira fields` and the generated `references/fields.md` show each alias's access and format.
- Issue creation reuses create metadata for up to 24 hours per issue type. Run
  `lassi jira issue createmeta <PROJECT> --type <TYPE>` to refresh it explicitly, or omit
  `--type` to refresh every issue type in the project. Dry-run creation can also populate the
  cache without creating an issue.

### Fixed

- Create-field metadata requests allow at least three minutes and do not retry their own
  timeout. Timeout and cached-validation errors include instructions to refresh metadata.
- Updated development dependencies to clear all reported npm audit findings.

### Upgrading

Run `lassi doctor`: it lists string aliases of custom fields, which are now read-only. Rewrite the
ones you edit as `{ "id": "customfield_…", "editable": true }`. Fetch working files again with
`lassi jira issue get <KEY> --out <file>`. The next `lassi jira issue export` renders unedited
archive files once more in the new layout, and the next `lassi search index` embeds them again.
Run `lassi skills install` to refresh the bundled agent skills. If the installer reports
conflicts, back up and review customized skills before using `--force`, which overwrites them.

## 0.1.0-alpha.7

### Breaking changes

- Jira issue comments, attachments, transitions, and links now live under `lassi jira issue`.
  Project component and version catalogs now live under `lassi jira project`.
- Confluence page comment listing and creation, and attachment downloads, now live under
  `lassi confluence page`. Comment deletion remains `lassi confluence comment delete <COMMENT_ID>`.

The previous paths for moved commands are no longer accepted. Arguments and options retain
their meanings. After upgrading, run `lassi skills install` to refresh the bundled agent skills.
Reuse the original target and selection options, including `--project <dir>` for project-local
skills; without `--project`, the installer targets the global `~/.agents/skills/` directory.
If the installer reports conflicts, back up and review customized skills before using `--force`,
which overwrites those files. Use `lassi help --all` for the current command reference.
