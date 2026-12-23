import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import path from "node:path"
import {
  DEPENDENCY_LICENSES,
  resolveAsset,
  type DependencyLicense,
  type EgressAsset,
} from "./larpcode-egress-manifest.js"

// Pins and verification for the binaries bundled next to LarpCode. The
// download script and the installer/desktop staging scripts both read these
// values so bundled copies can never drift from the runtime auto-install
// manifest.

export type InstallerDepsTarget = "windows-x64" | "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64"

export const DEFAULT_INSTALLER_DEPS_TARGET: InstallerDepsTarget = "windows-x64"

export const INSTALLER_DEPS_TARGETS: readonly InstallerDepsTarget[] = [
  "windows-x64",
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
]

const TARGETS: Record<InstallerDepsTarget, { platform: "win32" | "linux" | "darwin"; arch: "x64" | "arm64" }> = {
  "windows-x64": { platform: "win32", arch: "x64" },
  "linux-x64": { platform: "linux", arch: "x64" },
  "linux-arm64": { platform: "linux", arch: "arm64" },
  "darwin-x64": { platform: "darwin", arch: "x64" },
  "darwin-arm64": { platform: "darwin", arch: "arm64" },
}

export function parseInstallerDepsTarget(value: string | undefined): InstallerDepsTarget {
  if (!value || !value.trim()) return DEFAULT_INSTALLER_DEPS_TARGET
  const normalized = value.trim().toLowerCase()
  if (normalized === "windows-x64" || normalized === "win32-x64" || normalized === "win-x64") return "windows-x64"
  if ((INSTALLER_DEPS_TARGETS as readonly string[]).includes(normalized)) return normalized as InstallerDepsTarget
  throw new Error(
    `Unsupported installer deps target '${value}'. Expected one of: ${INSTALLER_DEPS_TARGETS.join(", ")}`,
  )
}

export type InstallerDepsPins = {
  readonly target: InstallerDepsTarget
  readonly wireproxy: EgressAsset
  readonly wgcf: EgressAsset
  readonly usque: EgressAsset
  readonly tor: EgressAsset
  readonly impersonate: EgressAsset
  readonly licenses: {
    readonly wireproxy: DependencyLicense
    readonly wgcf: DependencyLicense
    readonly usque: DependencyLicense
    readonly impersonate: DependencyLicense
  }
}

export function installerDepsPins(target: InstallerDepsTarget = DEFAULT_INSTALLER_DEPS_TARGET): InstallerDepsPins {
  const { platform, arch } = TARGETS[target]
  const asset = (id: "wireproxy" | "wgcf" | "usque" | "tor" | "impersonate") => {
    const resolved = resolveAsset(id, platform, arch)
    if (!resolved) throw new Error(`${id} is not available for ${target}`)
    return resolved
  }
  return {
    target,
    wireproxy: asset("wireproxy"),
    wgcf: asset("wgcf"),
    usque: asset("usque"),
    tor: asset("tor"),
    impersonate: asset("impersonate"),
    licenses: {
      wireproxy: DEPENDENCY_LICENSES.wireproxy,
      wgcf: DEPENDENCY_LICENSES.wgcf,
      usque: DEPENDENCY_LICENSES.usque,
      impersonate: DEPENDENCY_LICENSES.impersonate,
    },
  }
}

export type InstallerFileExpectation = {
  readonly file: string
  readonly sha256?: string
  readonly nonEmpty?: boolean
}

export function installerDepsExpectations(
  target: InstallerDepsTarget = DEFAULT_INSTALLER_DEPS_TARGET,
): InstallerFileExpectation[] {
  const pins = installerDepsPins(target)
  return [
    { file: `warp/${pins.wireproxy.binary}`, nonEmpty: true },
    {
      file: `warp/${pins.wgcf.binary}`,
      ...(pins.wgcf.archive === "file" ? { sha256: pins.wgcf.sha256 } : { nonEmpty: true }),
    },
    { file: "warp/LICENSE.wireproxy", sha256: pins.licenses.wireproxy.sha256 },
    { file: "warp/LICENSE.wgcf", sha256: pins.licenses.wgcf.sha256 },
    { file: `warp/${pins.usque.binary}`, nonEmpty: true },
    { file: "warp/LICENSE.usque", sha256: pins.licenses.usque.sha256 },
    { file: `tor/${pins.tor.binary}`, nonEmpty: true },
    { file: "tor/geoip", nonEmpty: true },
    { file: `impersonate/${pins.impersonate.binary}`, nonEmpty: true },
    { file: "impersonate/LICENSE", nonEmpty: true },
  ]
}

export function installerDepsExecutables(
  target: InstallerDepsTarget = DEFAULT_INSTALLER_DEPS_TARGET,
): string[] {
  const pins = installerDepsPins(target)
  return [
    `warp/${pins.wireproxy.binary}`,
    `warp/${pins.wgcf.binary}`,
    `warp/${pins.usque.binary}`,
    `tor/${pins.tor.binary}`,
    `impersonate/${pins.impersonate.binary}`,
  ]
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256")
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve())
  })
  return hash.digest("hex")
}

export async function verifyInstallerDeps(
  root: string,
  expectations: readonly InstallerFileExpectation[] = installerDepsExpectations(),
): Promise<string[]> {
  const problems: string[] = []
  for (const expectation of expectations) {
    const file = path.join(root, expectation.file)
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size === 0) {
        problems.push(`${expectation.file} is missing or empty`)
        continue
      }
      if (expectation.sha256) {
        const actual = await sha256File(file)
        if (actual !== expectation.sha256.toLowerCase()) {
          problems.push(`${expectation.file} sha256 mismatch: expected ${expectation.sha256}, got ${actual}`)
        }
      }
    } catch {
      problems.push(`${expectation.file} is missing`)
    }
  }
  return problems
}
