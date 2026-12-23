import fs from "node:fs"
import path from "node:path"
import { roots } from "#global-roots"

// Persistent LarpCode switches that are not part of OpenCode's config schema.
// Environment variables win when set, so existing launch scripts keep working;
// otherwise the file lets the desktop and TUI change behavior without a
// restart. Missing file means the defaults below.
const FILE = path.join(roots("opencode").data, "larpcode-settings.json")

export type Egress = "direct" | "warp" | "tor"
export type WarpProtocol = "wireguard" | "masque"
export type Key = "autoRotate" | "forceTor" | "egress" | "warpProtocol"
export type Source = "env" | "file" | "default"

export const DEFAULT_AUTO_JB_CATALOG_URL =
  "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json"

export type Stored = {
  autoRotate?: boolean
  autoRotateMaxPerHour?: number
  forceTor?: boolean
  egress?: Egress
  warpProtocol?: WarpProtocol
  resumeAfterRotation?: boolean
  egressIdentity?: boolean
  autoJbCatalogUrl?: string
  autoJbCatalogTtlHours?: number
}

export type Resolved = {
  autoRotate: boolean
  autoRotateMaxPerHour: number
  forceTor: boolean
  egress: Egress
  warpProtocol: WarpProtocol
  resumeAfterRotation: boolean
  egressIdentity: boolean
  autoJbCatalogUrl: string
  autoJbCatalogTtlHours: number
}

export type Patch = Partial<Resolved>

export const Defaults: Resolved = {
  autoRotate: true,
  autoRotateMaxPerHour: 30,
  forceTor: false,
  egress: "direct",
  warpProtocol: "masque",
  resumeAfterRotation: true,
  egressIdentity: false,
  autoJbCatalogUrl: DEFAULT_AUTO_JB_CATALOG_URL,
  autoJbCatalogTtlHours: 6,
}

export function filePath() {
  return FILE
}

function read(): Stored {
  try {
    const value = JSON.parse(fs.readFileSync(FILE, "utf8")) as unknown
    return value && typeof value === "object" ? (value as Stored) : {}
  } catch {
    return {}
  }
}

function write(state: Stored) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true })
  const temp = `${FILE}.${process.pid}.tmp`
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), "utf8")
  fs.renameSync(temp, FILE)
}

function envBool(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  if (!value) return undefined
  if (["1", "true", "yes", "on"].includes(value)) return true
  if (["0", "false", "no", "off"].includes(value)) return false
  return undefined
}

function envNumber(name: string): number | undefined {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function isEgress(value: unknown): value is Egress {
  return value === "direct" || value === "warp" || value === "tor"
}

function envEgress(name: string): Egress | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  return isEgress(value) ? value : undefined
}

function isWarpProtocol(value: unknown): value is WarpProtocol {
  return value === "wireguard" || value === "masque"
}

function envWarpProtocol(name: string): WarpProtocol | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  return isWarpProtocol(value) ? value : undefined
}

function storedWarpProtocol(value: unknown): WarpProtocol | undefined {
  return isWarpProtocol(value) ? value : undefined
}

function storedBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

function storedNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined
}

function storedEgress(value: unknown): Egress | undefined {
  return isEgress(value) ? value : undefined
}

function storedString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function envString(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined ? undefined : value.trim()
}

function validCatalogUrl(value: string): boolean {
  if (value === "") return true
  try {
    const url = new URL(value)
    return url.protocol === "https:" || url.protocol === "http:"
  } catch {
    return false
  }
}

export function resolved(): Resolved {
  const state = read()
  // `egress` is the public choice. `forceTor` stays as a compatibility alias
  // because the bootstrap and Tor dispatcher installed before this setting
  // existed, and older larpcode-settings.json files only carry forceTor.
  const forced = envBool("LARPCODE_FORCE_TOR")
  const egress =
    envEgress("LARPCODE_EGRESS") ??
    (forced === true ? "tor" : forced === false ? "warp" : undefined) ??
    storedEgress(state.egress) ??
    (storedBool(state.forceTor) === true ? "tor" : storedBool(state.forceTor) === false ? "warp" : Defaults.egress)
  const envCatalogUrl = envString("LARPCODE_AUTO_JB_CATALOG_URL")
  const storedCatalogUrl = storedString(state.autoJbCatalogUrl)
  const catalogUrl =
    envCatalogUrl !== undefined && validCatalogUrl(envCatalogUrl)
      ? envCatalogUrl
      : storedCatalogUrl !== undefined && validCatalogUrl(storedCatalogUrl)
        ? storedCatalogUrl
        : Defaults.autoJbCatalogUrl
  return {
    autoRotate: envBool("LARPCODE_AUTO_ROTATE") ?? storedBool(state.autoRotate) ?? Defaults.autoRotate,
    autoRotateMaxPerHour:
      envNumber("LARPCODE_AUTO_ROTATE_MAX_PER_HOUR") ??
      storedNumber(state.autoRotateMaxPerHour) ??
      Defaults.autoRotateMaxPerHour,
    forceTor: egress === "tor",
    egress,
    warpProtocol:
      envWarpProtocol("LARPCODE_WARP_PROTOCOL") ?? storedWarpProtocol(state.warpProtocol) ?? Defaults.warpProtocol,
    resumeAfterRotation:
      envBool("LARPCODE_RESUME_AFTER_ROTATION") ??
      storedBool(state.resumeAfterRotation) ??
      Defaults.resumeAfterRotation,
    egressIdentity:
      envBool("LARPCODE_EGRESS_IDENTITY") ?? storedBool(state.egressIdentity) ?? Defaults.egressIdentity,
    autoJbCatalogUrl: catalogUrl,
    autoJbCatalogTtlHours:
      envNumber("LARPCODE_AUTO_JB_CATALOG_TTL_HOURS") ??
      storedNumber(state.autoJbCatalogTtlHours) ??
      Defaults.autoJbCatalogTtlHours,
  }
}

export function sources(): Record<Key, Source> {
  const state = read()
  const source = (env: string, value: unknown): Source =>
    envBool(env) !== undefined ? "env" : storedBool(value) !== undefined ? "file" : "default"
  const egressSource: Source =
    envEgress("LARPCODE_EGRESS") !== undefined || envBool("LARPCODE_FORCE_TOR") !== undefined
      ? "env"
      : storedEgress(state.egress) !== undefined || storedBool(state.forceTor) !== undefined
        ? "file"
        : "default"
  const warpProtocolSource: Source =
    envWarpProtocol("LARPCODE_WARP_PROTOCOL") !== undefined
      ? "env"
      : storedWarpProtocol(state.warpProtocol) !== undefined
        ? "file"
        : "default"
  return {
    autoRotate: source("LARPCODE_AUTO_ROTATE", state.autoRotate),
    forceTor: egressSource,
    egress: egressSource,
    warpProtocol: warpProtocolSource,
  }
}

export function set(patch: Patch): Resolved {
  const current = read()
  // Copy only recognized fields so stale or removed keys disappear from the
  // file on the next write.
  const next: Stored = {
    autoRotate: storedBool(current.autoRotate),
    autoRotateMaxPerHour: storedNumber(current.autoRotateMaxPerHour),
    forceTor: storedBool(current.forceTor),
    egress: storedEgress(current.egress),
    warpProtocol: storedWarpProtocol(current.warpProtocol),
    resumeAfterRotation: storedBool(current.resumeAfterRotation),
    egressIdentity: storedBool(current.egressIdentity),
    autoJbCatalogUrl: storedString(current.autoJbCatalogUrl),
    autoJbCatalogTtlHours: storedNumber(current.autoJbCatalogTtlHours),
  }
  if (patch.autoRotate !== undefined) next.autoRotate = Boolean(patch.autoRotate)
  if (patch.resumeAfterRotation !== undefined) next.resumeAfterRotation = Boolean(patch.resumeAfterRotation)
  if (patch.egressIdentity !== undefined) next.egressIdentity = Boolean(patch.egressIdentity)
  if (patch.autoJbCatalogUrl !== undefined) {
    const value = String(patch.autoJbCatalogUrl).trim()
    if (!validCatalogUrl(value)) throw new Error("autoJbCatalogUrl must be an http(s) URL or empty")
    next.autoJbCatalogUrl = value
  }
  if (patch.autoJbCatalogTtlHours !== undefined) {
    const value = Number(patch.autoJbCatalogTtlHours)
    if (!Number.isFinite(value) || value < 1) throw new Error("autoJbCatalogTtlHours must be at least 1")
    next.autoJbCatalogTtlHours = Math.floor(value)
  }
  if (patch.egress !== undefined) {
    if (!isEgress(patch.egress)) throw new Error("egress must be direct, warp, or tor")
    next.egress = patch.egress
    next.forceTor = patch.egress === "tor"
  } else if (patch.forceTor !== undefined) {
    next.forceTor = Boolean(patch.forceTor)
    next.egress = patch.forceTor ? "tor" : "warp"
  }
  if (patch.warpProtocol !== undefined) {
    if (!isWarpProtocol(patch.warpProtocol)) throw new Error("warpProtocol must be wireguard or masque")
    next.warpProtocol = patch.warpProtocol
  }
  if (patch.autoRotateMaxPerHour !== undefined) {
    const value = Number(patch.autoRotateMaxPerHour)
    if (!Number.isFinite(value) || value < 1) throw new Error("autoRotateMaxPerHour must be at least 1")
    next.autoRotateMaxPerHour = Math.floor(value)
  }
  write(next)
  return resolved()
}
