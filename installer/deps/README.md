# Installer dependencies

`script/stage-installer.ts` refuses to build unless these files exist and
match the pinned hashes in `packages/util/src/larpcode-egress-manifest.ts`.
The default Windows x64 layout is:

```
installer/deps/warp/wireproxy.exe           wireproxy v1.1.3 (Windows x86_64)
installer/deps/warp/wgcf.exe                wgcf v2.3.1 (Windows x86_64)
installer/deps/warp/usque.exe               usque v5.0.0 (Windows x86_64)
installer/deps/warp/LICENSE.wireproxy       wireproxy ISC license
installer/deps/warp/LICENSE.wgcf            wgcf MIT license
installer/deps/warp/LICENSE.usque           usque MIT license
installer/deps/tor/tor.exe                  Tor Expert Bundle (Windows x86_64)
installer/deps/tor/geoip                    Tor's IPv4 country table
installer/deps/tor/geoip6                   Tor's IPv6 country table (optional)
installer/deps/impersonate/curl-impersonate.exe
installer/deps/impersonate/LICENSE
installer/deps/electron/electron.exe        Electron runtime (or a node_modules fallback)
```

Linux and macOS targets use the same layout with `wireproxy`, `wgcf`, `usque`,
`tor`, and `curl-impersonate` (no `.exe`) plus their license files.

These binaries are third-party releases and are intentionally not committed.
Fetch them with:

```powershell
bun run script/fetch-installer-deps.ts
bun run script/fetch-electron.ts
```

`fetch-installer-deps.ts` resolves the pinned Tor, curl-impersonate, wireproxy,
wgcf, and usque assets from the shared manifest for the selected target and
verifies every download's SHA-256. wireproxy, wgcf, and usque use the same
pinned URLs, hashes, and license files as the runtime installer
(`packages/util/src/larpcode-egress-manifest.ts`); the license files are
fetched from the pinned release tags and verified too. curl-impersonate and
its upstream `LICENSE` are extracted from the pinned release tarball. To review
and use newer Tor or curl-impersonate binaries instead, override the URLs (and
optional hashes):

```powershell
$env:TOR_EXPERT_URL="https://archive.torproject.org/tor-package-archive/torbrowser/<version>/tor-expert-bundle-windows-x86_64-<version>.tar.gz"
$env:CURL_IMPERSONATE_URL="https://github.com/lexiforest/curl-impersonate/releases/download/<version>/<asset>.tar.gz"
bun run script/fetch-installer-deps.ts
```

Desktop packages for Linux and macOS stage the same layout with target-specific
binaries by passing `--target=linux-x64`, `--target=linux-arm64`,
`--target=darwin-x64`, or `--target=darwin-arm64` (or setting
`LARPCODE_INSTALLER_DEPS_TARGET`). Their `deps` tree is verified against the
same manifest when electron-builder packages the app, Linux/macOS binaries are
marked executable, and macOS signing/notarization includes the bundled
binaries. Standalone CLI builds (`packages/cli/script/build.ts`) copy the
staged `impersonate` binary and `LICENSE` into `deps/impersonate` beside
`bin/opencode`; distribution builds (`LARPCODE_CLI_DISTRIBUTION=1`) require the
matching target to be staged first. Tor, curl-impersonate, and the WARP helpers
(wireproxy/wgcf/usque) are launched on demand by the sidecar and stop with
LarpCode; wireproxy and usque run entirely in userspace and need no
system-wide WARP service or admin rights. curl-impersonate is used for
`opencode.ai` requests when present,
subject to the shared env → bundled → managed → PATH lookup order.
