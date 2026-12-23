// Shared LarpCode egress state. The server's EgressService writes the live
// snapshot here; the router reads it on every request; clients replace it in
// memory with the server-issued descriptor. Public projections strip proxy
// credentials.

import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { roots } from "#global-roots"
import { canonicalEgressIdentity } from "./larpcode-egress-identity.js"

export type EgressMode = "direct" | "warp" | "tor"
export type EgressPhase = "off" | "starting" | "ready" | "active" | "rotating" | "failed" | "stopping"
export type RouteReason =
  | "selected"
  | "loopback"
  | "private"
  | "no_proxy"
  | "tor-host"
  | "not-tor-host"
  | "not-ready"

export type RouteDecision = {
  readonly route: EgressMode
  readonly reason: RouteReason
}

export type WarpEndpoint = {
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly healthPort?: number
  readonly exitIp?: string
}

export type TorEndpoint = {
  readonly socksUrl: string
  readonly httpUrl: string
  readonly httpPort?: number
  readonly controlPort?: number
  readonly exitIp?: string
}

export type LastRequest = {
  readonly host: string
  readonly route: EgressMode
  readonly reason: RouteReason
  readonly at: number
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
}

export type RotationHistoryEntry = {
  readonly at: number
  readonly mode: string
  readonly status: string
  readonly ipBefore: string | null
  readonly ipAfter: string | null
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
}

export type BurnedIpEntry = {
  ip: string
  at: number
  reason: string
  mode?: string
}

export type IpUsageEntry = {
  ip: string
  requests: number
  tokens: number
  firstAt: number
  lastAt: number
  burnedAt?: number
}

export type RequestLogEntry = {
  readonly at: number
  readonly host: string
  readonly route: EgressMode
  readonly reason: RouteReason
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
  readonly ip?: string
}

export type RequestLogDetail = {
  readonly status?: number
  readonly durationMs?: number
  readonly providerID?: string
  readonly modelID?: string
  readonly tokens?: number
}

export type Installing = {
  readonly id: string
  readonly name: string
  readonly version: string
}

export type EgressSnapshot = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly exitIp?: string
  readonly verifiedAt?: number
  readonly activeAt?: number
  readonly rotatedAt?: number
  readonly lastRotation?: {
    readonly status: string
    readonly ipBefore: string | null
    readonly ipAfter: string | null
    readonly at: number
  }
  readonly lastRequest?: LastRequest
  readonly history?: readonly RotationHistoryEntry[]
  readonly requestLog?: readonly RequestLogEntry[]
  readonly ipUsage?: readonly IpUsageEntry[]
  readonly installing?: Installing
  readonly warp?: WarpEndpoint
  readonly tor?: TorEndpoint
}

export type PublicEgressState = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step?: string
  readonly error?: string
  readonly retryable?: boolean
  readonly exitIp?: string
  readonly verifiedAt?: number
  readonly activeAt?: number
  readonly rotatedAt?: number
  readonly lastRotation?: EgressSnapshot["lastRotation"]
  readonly lastRequest?: LastRequest
  readonly history?: readonly RotationHistoryEntry[]
  readonly requestLog?: readonly RequestLogEntry[]
  readonly ipUsage?: readonly IpUsageEntry[]
  readonly installing?: Installing
  readonly warp?: { readonly host: string; readonly httpPort?: number; readonly socksPort?: number; readonly ready: boolean }
  readonly tor?: {
    readonly host: string
    readonly socksPort?: number
    readonly httpPort?: number
    readonly controlPort?: number
    readonly ready: boolean
  }
}

export class EgressNotReadyError extends Error {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly step: string | undefined
  readonly retryable: boolean

  constructor(snapshot: EgressSnapshot, detail?: string) {
    const label = snapshot.mode === "warp" ? "WARP" : snapshot.mode === "tor" ? "Tor" : "Egress"
    const parts: string[] = []
    if (snapshot.step) parts.push(snapshot.step)
    if (snapshot.error && snapshot.error !== snapshot.step) parts.push(snapshot.error)
    if (detail) parts.push(detail)
    const reason = parts
      .join(": ")
      .trim()
      .replace(/\.+$/, "")
    super(
      reason
        ? `${label} is not ready: ${reason}. Open Network settings or switch to Direct.`
        : `${label} is not ready. Open Network settings or switch to Direct.`,
    )
    this.name = "EgressNotReadyError"
    this.mode = snapshot.mode
    this.phase = snapshot.phase
    this.step = snapshot.step
    this.retryable = snapshot.retryable !== false
  }
}

let snapshot: EgressSnapshot = { mode: "direct", phase: "off" }
const listeners = new Set<(value: EgressSnapshot) => void>()
let rawFetchImpl: typeof fetch | undefined

export function getEgressSnapshot(): EgressSnapshot {
  return snapshot
}

function stateLine(value: EgressSnapshot): string {
  return (
    "[egress] state mode=" + value.mode + " phase=" + value.phase +
    (value.step ? " step=" + JSON.stringify(value.step) : "") +
    (value.error ? " error=" + JSON.stringify(value.error) : "") +
    (value.exitIp ? " ip=" + value.exitIp : "")
  )
}

export function setEgressSnapshot(next: EgressSnapshot, notify = true): EgressSnapshot {
  const changed =
    snapshot.mode !== next.mode ||
    snapshot.phase !== next.phase ||
    snapshot.step !== next.step ||
    snapshot.error !== next.error ||
    snapshot.exitIp !== next.exitIp ||
    snapshot.lastRequest?.host !== next.lastRequest?.host ||
    snapshot.lastRequest?.at !== next.lastRequest?.at ||
    snapshot.lastRotation?.at !== next.lastRotation?.at ||
    snapshot.history?.length !== next.history?.length ||
    snapshot.history?.[0]?.at !== next.history?.[0]?.at ||
    snapshot.requestLog?.length !== next.requestLog?.length ||
    snapshot.requestLog?.[0]?.at !== next.requestLog?.[0]?.at ||
    snapshot.rotatedAt !== next.rotatedAt ||
    snapshot.verifiedAt !== next.verifiedAt
  snapshot = next
  if (changed) writeDiag(stateLine(next))
  if (notify) {
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch {
        /* observers must never break routing */
      }
    }
  }
  return snapshot
}

export function updateEgressSnapshot(
  patch: Partial<EgressSnapshot> | ((current: EgressSnapshot) => EgressSnapshot),
  notify = true,
): EgressSnapshot {
  if (typeof patch === "function") return setEgressSnapshot(patch(snapshot), notify)
  return setEgressSnapshot({ ...snapshot, ...patch }, notify)
}

export function subscribeEgress(listener: (value: EgressSnapshot) => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function resetEgressSnapshot(): EgressSnapshot {
  return setEgressSnapshot({ mode: "direct", phase: "off" })
}

// Route diagnostics (never include credentials). LARPCODE_DIAG gates the
// per-request route line so normal installs do not grow the log on every call.
export function logEgressDecision(host: string, decision: RouteDecision, endpoint?: string): void {
  if (process.env.LARPCODE_DIAG !== "1") return
  writeDiag("[egress] host=" + host + " route=" + decision.route + " reason=" + decision.reason + (endpoint ? " proxy=" + endpoint : ""))
}

function redactEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.host
  } catch {
    return undefined
  }
}

// Called by the provider request path only after response headers arrive
// through a verified tunnel. This is what upgrades ready -> active. The
// optional detail appends to the bounded per-request log and per-IP usage.
export function markEgressRequest(
  route: EgressMode,
  host: string,
  reason: RouteReason = "selected",
  detail: RequestLogDetail = {},
): EgressSnapshot {
  if (route === "direct") return snapshot
  if (snapshot.mode !== route) return snapshot
  if (snapshot.phase !== "ready" && snapshot.phase !== "active") return snapshot
  const now = Date.now()
  const entry: RequestLogEntry = {
    at: now,
    host,
    route,
    reason,
    ...(detail.status !== undefined ? { status: detail.status } : {}),
    ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
    ...(detail.providerID !== undefined ? { providerID: detail.providerID } : {}),
    ...(detail.modelID !== undefined ? { modelID: detail.modelID } : {}),
    ...(snapshot.exitIp ? { ip: snapshot.exitIp } : {}),
  }
  const ipUsage = snapshot.exitIp ? updateUsage(snapshot.ipUsage, snapshot.exitIp, detail.tokens, now) : snapshot.ipUsage
  return setEgressSnapshot({
    ...snapshot,
    phase: "active",
    activeAt: snapshot.activeAt ?? now,
    lastRequest: {
      host,
      route,
      reason,
      at: now,
      ...(detail.status !== undefined ? { status: detail.status } : {}),
      ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
      ...(detail.providerID !== undefined ? { providerID: detail.providerID } : {}),
      ...(detail.modelID !== undefined ? { modelID: detail.modelID } : {}),
    },
    requestLog: [entry, ...(snapshot.requestLog ?? [])].slice(0, 50),
    ...(ipUsage ? { ipUsage } : {}),
  })
}

function updateUsage(
  current: readonly IpUsageEntry[] | undefined,
  ip: string,
  tokens: number | undefined,
  now: number,
): IpUsageEntry[] {
  const list = [...(current ?? [])]
  const existing = list.find((item) => item.ip === ip)
  if (existing) {
    existing.requests += 1
    if (tokens) existing.tokens += Math.max(0, Math.floor(tokens))
    existing.lastAt = now
  } else {
    list.unshift({ ip, requests: 1, tokens: tokens ? Math.max(0, Math.floor(tokens)) : 0, firstAt: now, lastAt: now })
  }
  return list.slice(0, 50)
}

/** Append one rotation record to `lastRotation` and the bounded history ring. */
export function recordRotationHistory(entry: RotationHistoryEntry): EgressSnapshot {
  return updateEgressSnapshot((current) => ({
    ...current,
    lastRotation: {
      status: entry.status,
      ipBefore: entry.ipBefore,
      ipAfter: entry.ipAfter,
      at: entry.at,
    },
    history: [entry, ...(current.history ?? [])].slice(0, 50),
  }))
}

/** Mark an exit IP burned in the in-memory usage view. */
export function markIpBurned(ip: string | undefined | null, now = Date.now()): EgressSnapshot {
  const target = canonicalEgressIdentity(ip) || (typeof ip === "string" ? ip.trim() : "")
  if (!target) return snapshot
  const usage = (snapshot.ipUsage ?? []).map((item) =>
    (canonicalEgressIdentity(item.ip) || item.ip) === target ? { ...item, burnedAt: item.burnedAt ?? now } : item,
  )
  return updateEgressSnapshot({ ...snapshot, ipUsage: usage }, false)
}

// The client-only descriptor includes the per-install proxy credentials so
// desktop main / CLI commands can use the server's single tunnel. Never expose
// this through the public UI projection or logs.
export type EgressClientDescriptor = {
  readonly mode: EgressMode
  readonly phase: EgressPhase
  readonly ready: boolean
  readonly exitIp?: string
  readonly step?: string
  readonly error?: string
  readonly warp?: { readonly httpUrl: string; readonly socksUrl?: string; readonly healthPort?: number }
  readonly tor?: {
    readonly socksUrl: string
    readonly httpUrl: string
    readonly httpPort?: number
    readonly controlPort?: number
  }
  readonly lastRequest?: LastRequest
}

export function clientDescriptor(value: EgressSnapshot = snapshot): EgressClientDescriptor {
  const ready = (value.phase === "ready" || value.phase === "active") && value.mode !== "direct"
  return {
    mode: value.mode,
    phase: value.phase,
    ready,
    exitIp: value.exitIp,
    step: value.step,
    error: value.error,
    lastRequest: value.lastRequest,
    warp:
      value.warp && value.mode === "warp"
        ? {
            httpUrl: value.warp.httpUrl,
            ...(value.warp.socksUrl ? { socksUrl: value.warp.socksUrl } : {}),
            healthPort: value.warp.healthPort,
          }
        : undefined,
    tor:
      value.tor && value.mode === "tor"
        ? {
            socksUrl: value.tor.socksUrl,
            httpUrl: value.tor.httpUrl,
            httpPort: value.tor.httpPort,
            controlPort: value.tor.controlPort,
          }
        : undefined,
  }
}

/** Safe endpoint label for logs: host:port with credentials stripped. */
export function safeEndpoint(value: string | undefined): string | undefined {
  return redactEndpoint(value)
}

export function setRawFetch(fetcher: typeof fetch | undefined): void {
  rawFetchImpl = fetcher
}

export function rawFetch(): typeof fetch {
  return rawFetchImpl ?? fetch
}

export function larpcodeGlobalDataDir(): string {
  return roots("opencode").data
}

export function larpcodeDataDir(): string {
  return join(larpcodeGlobalDataDir(), "larpcode")
}

export function diagLogPath(): string {
  return join(larpcodeGlobalDataDir(), "log", "larpcode-diag.log")
}

export function diag(line: string): void {
  if (process.env.LARPCODE_DIAG !== "1") return
  writeDiag(line)
}

export function writeDiag(line: string): void {
  try {
    const file = diagLogPath()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { encoding: "utf8" })
  } catch {
    /* diagnostics must never break the request */
  }
}

function parseProxyUrl(value: string | undefined): { host: string; port?: number } | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return { host: url.hostname, port: url.port ? Number(url.port) : undefined }
  } catch {
    return undefined
  }
}

export function publicEgressState(value: EgressSnapshot = snapshot): PublicEgressState {
  const warp = parseProxyUrl(value.warp?.httpUrl) ?? parseProxyUrl(value.warp?.socksUrl)
  const torHttp = parseProxyUrl(value.tor?.httpUrl)
  const torSocks = parseProxyUrl(value.tor?.socksUrl)
  return {
    mode: value.mode,
    phase: value.phase,
    step: value.step,
    error: value.error,
    retryable: value.retryable,
    exitIp: value.exitIp,
    verifiedAt: value.verifiedAt,
    activeAt: value.activeAt,
    rotatedAt: value.rotatedAt,
    lastRotation: value.lastRotation,
    lastRequest: value.lastRequest,
    history: value.history,
    requestLog: value.requestLog,
    ipUsage: value.ipUsage,
    installing: value.installing,
    warp: value.warp
      ? {
          host: warp?.host ?? "127.0.0.1",
          httpPort: parseProxyUrl(value.warp.httpUrl)?.port,
          socksPort: parseProxyUrl(value.warp.socksUrl)?.port,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
    tor: value.tor
      ? {
          host: torHttp?.host ?? torSocks?.host ?? "127.0.0.1",
          socksPort: torSocks?.port,
          httpPort: torHttp?.port,
          controlPort: value.tor.controlPort,
          ready: value.phase === "ready" || value.phase === "active",
        }
      : undefined,
  }
}

export function commandLineForPid(pid: number): string | undefined {
  try {
    if (process.platform === "linux") {
      const raw = require("node:fs").readFileSync(`/proc/${pid}/cmdline`, "utf8") as string
      return raw.replace(/\0/g, " ").trim()
    }
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process")
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: "utf8", timeout: 5_000, windowsHide: true },
      )
      return String(out).trim()
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5_000 })
    return String(out).trim()
  } catch {
    return undefined
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function killPid(pid: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
  if (!isPidAlive(pid)) return false
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
