# LarpCode Desktop

The LarpCode desktop app, built with Electron on top of OpenCode.

## Development

```bash
bun install
bun dev
```

## Build

`bun run build` prepares `resources/` (icons, metainfo and the bundled CLI) and builds the app into `out/`.
`bun run pack` then packages it, unsigned, into `dist/desktop/` at the repository root: a `.app` tarball on macOS,
the unpacked app on Windows, and AppImage/deb/rpm on Linux. The release workflow signs and notarizes afterwards.

```bash
bun run build && bun run pack
```

Desktop packaging bundles the pinned egress helpers (`wireproxy`, `wgcf`, `tor`)
from `installer/deps` when present. Stage them for the target first with
`bun run script/fetch-installer-deps.ts --target=<target>` (Windows x64 also
bundles curl-impersonate). `afterPack` verifies the staged files against the
shared runtime manifest, marks Linux/macOS binaries executable, and macOS
signing/notarization (enabled by the `APPLE_ID`/`APPLE_API_KEY` environment
variables) includes the bundled binaries. Without a staged bundle, runtime
auto-install downloads and verifies the pinned helpers into user data; Windows
arm64 relies on this because wireproxy has no Windows arm64 release.

Both read the same environment as every other release package:

| Variable           | Meaning                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCODE_CHANNEL` | `local` (default for `bun dev`), `dev`, `beta`, or `latest`/`prod`. Picks the app identity, icons and bundled CLI.                         |
| `OPENCODE_VERSION` | Concrete display version stamped into the app and its packages. Defaults to the repo-root `VERSION`; `0.0.0-*` values are build metadata only. |
| `OPENCODE_TARGET`  | `darwin-arm64`, `darwin-x64`, `windows-arm64`, `windows-x64`, `linux-x64`, `linux-arm64`. Defaults to the host.                            |

The display version comes from the repo-root `VERSION` file (currently
`1.1.0`). A concrete non-preview `OPENCODE_VERSION` wins for release builds;
preview `0.0.0-*` values are never shown in the app. `bun run build`, `bun run
pack`, and direct `electron-builder` invocations all stamp this version into
the packaged app so `app.getVersion()` and the About view match `VERSION`.
Internal workspace `package.json` versions are not display versions and should
not be bumped for a release.

The CLI is placed outside `app.asar` in the application's resources directory, and packaging fails if it is missing.
`bun run build` uses `packages/cli/dist` when that holds the target's CLI. Otherwise `dev` (and `local`, unset or unrecognized)
downloads the published dev CLI, `beta` downloads the beta CLI, and `prod`/`latest` fail.

`bun dev` is separate from packaging: it uses local renderer/server mode, the dev app identity, and the CLI source by
default. `bun dev --download-server <version>` instead downloads that CLI version for local development.

## Networking

LarpCode routes its own traffic through app-scoped tunnels selected in
**Settings → Network** (Direct, WARP, or Tor). The server sidecar owns the
single `wireproxy`/`tor` tunnel; the desktop main process never starts one. For
WARP, main polls the sidecar's public egress state, reads the authenticated
loopback proxy descriptor only while WARP is ready, and applies the Electron
session proxy (`session.defaultSession.setProxy`) with loopback bypass and
proxy credentials answered through `app`'s `login` event. When WARP is not
ready or the sidecar is unavailable, the session points at a local reject
listener (fail closed) instead of falling back to a direct connection. On
stop, mode switch, or quit, main restores the session proxy it captured at
startup. The updater and renderer use `session.defaultSession.fetch`, so they
follow the session proxy too. Tor is enforced by the sidecar router for
`opencode.ai` requests only; other apps and shell commands are unaffected.
LarpCode does not set `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` for child
processes; Direct uses the normal connection. When the sidecar reports that
WARP or Tor cannot start because `wireproxy`, `wgcf`, or Tor is missing, the
desktop shows a native notification with the fix (`Settings → Network` setup or
`larpcode egress setup`, or switch to Direct); the notice is deduplicated per
failure until the tunnel recovers. The server runs the 15-second tunnel
watchdog, readiness checklist, route preview/probe, rotation history, and
per-request log; see [`docs/network.md`](../../docs/network.md) for routing
rules, readiness proofs, state directories, dependency auto-install, backup,
and CLI commands.

## Auto JB and backups

The sidecar forces an Auto JB catalog refresh on every server start and
revalidates stale copies in the background. The renderer's **Settings → General
→ Auto JB** section edits the catalog URL/TTL, shows remote/local counts and
cached copy status, triggers **Refresh now**, and lists local drop-in errors
from `<data>/auto-jb/local/`. **Settings → Backup** exports/restores encrypted
`.lcbak` files (settings, Auto JB sets, local drop-ins; no tunnel credentials or
egress history) through the sidecar's `/_larpcode/backup` routes.

## Beta channel

The release workflow publishes the Windows installer from a `v*` tag. The packaged app uses
`ai.larpcode.desktop` (`ai.larpcode.desktop.beta` and `ai.larpcode.desktop.dev` for preview
builds) and reads updates from the public `update.json` attached to the latest GitHub release.

## Startup benchmark

`perf/startup.bench.ts` times a launch with [strobe](https://github.com/anomalyco/strobe), from process spawn to what a
person waits for, in pairs of launches of two builds with an interval per case. Every launch runs in a private home
(its own `%APPDATA%`, XDG folders, database, config and service registration, the developer's `OPENCODE_*`, `OTEL_*`
and `SENTRY_*` environment removed), so it never touches the developer's app, profile or live service.

| Case                            | Launch                                                                              | Ends on      |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------ |
| launch to Home                  | Profile kept from earlier launches; the service already runs, from the bundled CLI. | Home         |
| launch to a restored tab        | Profile kept; the first launch's onboarding draft is restored.                      | The composer |
| launch to Home, service stopped | Profile kept; the desktop spawns its service.                                       | Home         |
| first launch                    | No profile or GPU shader caches: right after an install, onboarding opens a draft.  | The composer |
| dev start to Home               | `bun dev:desktop` with Vite's caches and `out` deleted.                             | Home         |

```bash
# A returning user's launches of two packaged builds (pack each with OPENCODE_CHANNEL=beta or prod), or two installed
# channels.
strobe bench perf/startup.bench.ts --target desktop --base exe:<old>/LarpCode.exe --head exe:<new>/LarpCode.exe
strobe bench perf/startup.bench.ts --target desktop --base app:opencode --head app:opencode-beta

# The first launch after an install.
strobe bench perf/startup.bench.ts --target install --base app:opencode --head app:opencode-beta

# The dev loop's cold start, dev against this checkout.
strobe bench perf/startup.bench.ts --target dev --base origin/dev --head .
```

strobe runs on Windows, macOS and Linux. Windows measures the most; on macOS a packaged launch needs a build whose bundle
id this account has never run (`packages/app/perf/README.md` lists what each OS gives).

Besides `launch.ready`, each launch reports its milestones as `launch.<name>` in ms since spawn: the main process's own
marks from its log (`entry`, `electron`, `window`, `served`, `bundle`, `logging`, `storage`, `init`, `layers`,
`visible`, `service.starting`, `service.ready`; `src/main/lifecycle/marks.ts`), or each step of the dev command's
output. `launch.painted` and `launch.settled` are when the window's pixels first and last changed, `cpu.work` is the CPU
every process used until ready, and `launch.node.*` is Node's bootstrap timing in builds that accept `--inspect`. The
first launch of each build is discarded, because a new binary pays the antivirus scan. The packaged
returning-user cases keep the GPU shader caches their build compiled in earlier launches, as a person's machine has
them; `first launch` starts each launch without them. `--why always` adds a profiled
launch per build: the main process and the renderer, both from their first statement.

A packaged beta or prod build registers itself as the `opencode://` handler when it starts, even from the bench; the
installed app takes the registration back on its next launch. Update checks use the app session
(`session.defaultSession.fetch`) and therefore follow the desktop's egress proxy lifecycle.
