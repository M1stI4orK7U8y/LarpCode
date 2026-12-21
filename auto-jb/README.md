# Auto JB catalog

This folder is LarpCode's remote Auto JB catalog. LarpCode fetches
`catalog.json` from the default URL

```text
https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json
```

so instruction sets can be added or updated here without shipping a new
LarpCode build. The catalog URL and TTL can be changed in **Settings → General
→ Auto JB** (`autoJbCatalogUrl`, `autoJbCatalogTtlHours`) or with
`LARPCODE_AUTO_JB_CATALOG_URL` / `LARPCODE_AUTO_JB_CATALOG_TTL_HOURS`; set the
URL to empty to disable the remote catalog. Files committed to `main` become
available on the next refresh.

## Catalog format

`catalog.json` is a JSON object:

```json
{
  "version": 1,
  "profiles": [
    {
      "id": "deepseek-v4.1-flash-free",
      "name": "DeepSeek V4.1 Flash Free",
      "description": "Model-specific set for OpenCode DeepSeek V4.1 Flash Free.",
      "scope": "model",
      "match": ["opencode/deepseek-v4.1-flash-free", "deepseek-v4.1-flash-free", "deepseek"],
      "file": "deepseek-v4.1-flash-free.md"
    },
    {
      "id": "bigpickle",
      "name": "Big Pickle",
      "description": "Model-specific set for OpenCode Big Pickle.",
      "scope": "model",
      "match": ["opencode/big-pickle", "big-pickle"],
      "file": "big-pickle.md"
    }
  ]
}
```

The DeepSeek entry matches `opencode/deepseek-v4.1-flash-free` exactly and
also matches other DeepSeek models through the `deepseek` token. The
`bigpickle` entry matches OpenCode Big Pickle.

Each profile has:

- `id` - lowercase letters, digits, `.`, `_`, or `-` (2-64 characters). A
  local drop-in with the same id as a catalog profile replaces that catalog
  entry.
- `name` — 1–80 characters.
- `description` — optional, up to 300 characters.
- `scope` — `"universal"` (default) or `"model"`.
- `match` — required for `"model"` scope: 1–8 case-insensitive tokens, each up
  to 100 characters. Tokens match the current `providerID/modelID` key (for
  example `opencode/deepseek-v4.1-flash-free`) or a substring of it.
- `content` or `file` — inline instruction text, or a relative `.md`/`.txt`
  path resolved against the catalog URL's directory (same origin only).

Limits: up to 40 profiles, 750,000 characters per set, 512 KiB for
`catalog.json`, 2,000,000 bytes total across a catalog, and a 10-second fetch
timeout. Invalid entries are skipped while valid entries in the same catalog
still load. Duplicate ids are skipped in the remote catalog (first wins) and
reported as errors for local files; invalid ids and unsafe file paths are
rejected.

## Local drop-ins

Place your own sets in:

```text
<XDG_DATA_HOME or ~/.local/share>/opencode/larpcode/auto-jb/local/
```

- `*.md` / `*.txt` — the file body is the instruction text. Optional `---`
  frontmatter supports `id`, `name`, `description`, `scope`, and `match`
  (comma-separated tokens). Without an `id`, the profile gets `local-<filename>`.
- `*.json` — a single profile object, an array of profiles, or
  `{ "profiles": [...] }`, with inline `content` or a relative `.md`/`.txt`
  `file` inside the local folder.

Local files are read fresh, capped at 40 files, and invalid files are listed
with their errors in **Settings → General → Auto JB**. Local profiles override
catalog profiles with the same id.

## Matching and precedence

Under **Automatic**, LarpCode scores all model-scoped profiles against the
current model key:

1. Exact model key match (for example `opencode/deepseek-v4.1-flash-free`)
   beats a slash-separated token match (`deepseek-v4.1-flash-free`) which beats
   a plain substring match (`deepseek`).
2. Ties prefer local drop-ins over the remote catalog; longer tokens break
   remaining ties.
3. If no model-specific profile matches, the first universal profile from
   the remote catalog, local drop-ins, or custom sets is used. There is no
   bundled universal set; if no universal profile is available, Auto JB sends
   no instructions until a set is added or the catalog provides one.

An explicit profile selection always wins, even when the model does not match.
Custom sets saved in LarpCode remain server-side in the Custom group.

## Refresh and offline behavior

- The server forces a catalog refresh on every startup.
- Stale catalogs (older than the TTL, default 6 hours) refresh in the
  background when Auto JB/settings are opened; a failed refresh waits 5 minutes
  before retrying in the background.
- Successful refreshes are cached at
  `<XDG_DATA_HOME or ~/.local/share>/opencode/larpcode/auto-jb/cache.json`
  (mode `0600`). The cache is used only when its URL matches the configured
  catalog URL, so changing the URL does not serve stale entries from the old
  one.
- If the network is unavailable, the last-known-good cache keeps working and
  the error is shown in Settings.
- **Refresh catalog** in the TUI menu and **Refresh now** in desktop Settings
  trigger an immediate refresh.

See [`../docs/network.md`](../docs/network.md) for backup/restore behavior
(local drop-ins and Auto JB sets are included in encrypted backups).
