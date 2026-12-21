import { createHash } from "node:crypto"
import path from "node:path"

export function parseCliVersion(output: string) {
  const marker = output.lastIndexOf(" v")
  const version = marker === -1 ? output : output.slice(marker + 2)

  if (!version) throw new Error("V2 CLI did not provide a version")

  return version
}

export function serviceVersion(input: {
  readonly channel: "local" | "dev" | "beta" | "prod"
  readonly isolated?: boolean
  readonly mode: "initial" | "reconnect"
  readonly version: string
}) {
  if (input.mode === "reconnect") return undefined

  if (input.channel === "beta" && !input.isolated) return undefined

  return input.version
}

// Retrying on timeout can also replace a server stuck in a migration longer than 120 s, which is accepted.
export function shouldRetryEnsure(_version: string | undefined, message: string) {
  return (
    message === "Background service failed to start" ||
    message === "Timed out waiting for the background service to start"
  )
}

export function stageName(version: string, arch = process.arch) {
  return `${version}-${arch}`.replace(/[^a-zA-Z0-9._-]/g, "-")
}

/** Stable identity for a bundled executable; a rebuilt binary gets a new stage file. */
export function binaryIdentity(input: { readonly size: number; readonly mtimeMs: number }) {
  return createHash("sha256").update(`${input.size}:${Math.trunc(input.mtimeMs)}`).digest("hex").slice(0, 12)
}

export function stagedBinaryName(identity: string, platform = process.platform) {
  return platform === "win32" ? `opencode-cli-${identity}.exe` : `opencode-cli-${identity}`
}

export function sameExecutable(left: string | undefined, right: string | undefined, platform = process.platform) {
  if (!left || !right) return false
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return platform === "win32" ? resolved.toLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

export function keptStages(bundledVersion: string, runningVersion?: string, arch = process.arch) {
  const stages = [stageName(bundledVersion, arch)]

  if (runningVersion && runningVersion !== bundledVersion) stages.push(stageName(runningVersion, arch))

  return stages
}
