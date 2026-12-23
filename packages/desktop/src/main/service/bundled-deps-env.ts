import { existsSync } from "node:fs"
import { join } from "node:path"

// The staged sidecar runs from the user-data CLI cache, outside the app
// resources tree, so its own dependency resolver cannot find bundled deps by
// walking its executable path. Pass the bundled binary locations through the
// child environment instead, mirroring the bundled layout and env keys used by
// @opencode/util/larpcode-dependencies (env override -> bundled -> managed -> PATH).

type BundledDependency = {
  readonly env:
    | "LARPCODE_CURL_IMPERSONATE"
    | "LARPCODE_WIREPROXY_BIN"
    | "LARPCODE_WGCF_BIN"
    | "LARPCODE_USQUE_BIN"
    | "LARPCODE_TOR_BIN"
  readonly folders: readonly string[]
  readonly binary: string
}

const BUNDLED_DEPENDENCIES: readonly BundledDependency[] = [
  { env: "LARPCODE_CURL_IMPERSONATE", folders: ["impersonate"], binary: "curl-impersonate" },
  { env: "LARPCODE_WIREPROXY_BIN", folders: ["warp", "wireproxy"], binary: "wireproxy" },
  { env: "LARPCODE_WGCF_BIN", folders: ["warp", "wgcf"], binary: "wgcf" },
  { env: "LARPCODE_USQUE_BIN", folders: ["warp", "usque"], binary: "usque" },
  { env: "LARPCODE_TOR_BIN", folders: ["tor"], binary: "tor" },
]

export function bundledDepsEnv(
  roots: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const dependency of BUNDLED_DEPENDENCIES) {
    // Never override an inherited value. An empty impersonate value explicitly
    // disables impersonation and must stay disabled.
    if (env[dependency.env] !== undefined) continue
    const binary = platform === "win32" ? `${dependency.binary}.exe` : dependency.binary
    for (const folder of dependency.folders) {
      let found = false
      for (const root of roots) {
        const candidate = join(root, folder, binary)
        if (!existsSync(candidate)) continue
        result[dependency.env] = candidate
        found = true
        break
      }
      if (found) break
    }
  }
  return result
}
