// Persisted egress rotation history, burned-IP list, and per-IP usage.
//
// The rotation history and burned addresses survive restarts so the Network
// page and CLI can explain what happened and auto-rotate avoids reusing an
// address that just hit a quota wall. All state lives under
// `<data>/egress/history.json`; writes are atomic (temp + rename).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  larpcodeDataDir,
  type BurnedIpEntry,
  type IpUsageEntry,
  type RotationHistoryEntry,
} from "./larpcode-egress-state.js"
import {
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
  nextFreeReset,
} from "./larpcode-egress-identity.js"

const MAX_ROTATIONS = 100
const MAX_BURNED = 200
const MAX_USAGE = 200
export const BURNED_IP_TTL_MS = 24 * 60 * 60 * 1000

type Store = {
  rotations: RotationHistoryEntry[]
  burned: BurnedIpEntry[]
  usage: IpUsageEntry[]
}

export function historyPath(): string {
  return join(larpcodeDataDir(), "egress", "history.json")
}

function sanitizeRotation(value: unknown): RotationHistoryEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<RotationHistoryEntry>
  if (typeof item.at !== "number" || typeof item.status !== "string" || typeof item.mode !== "string") return undefined
  return {
    at: item.at,
    mode: item.mode,
    status: item.status,
    ipBefore: typeof item.ipBefore === "string" ? item.ipBefore : null,
    ipAfter: typeof item.ipAfter === "string" ? item.ipAfter : null,
    ...(typeof item.step === "string" ? { step: item.step } : {}),
    ...(typeof item.error === "string" ? { error: item.error } : {}),
    ...(typeof item.retryAfterMs === "number" ? { retryAfterMs: item.retryAfterMs } : {}),
  }
}

function identityOf(ip: string): string {
  return canonicalEgressIdentity(ip) || ip.trim()
}

function burnedExpiresAt(entry: Pick<BurnedIpEntry, "ip" | "at">): number {
  return isIpv6EgressIdentity(entry.ip) ? nextFreeReset(entry.at) : entry.at + BURNED_IP_TTL_MS
}

function sanitizeBurned(value: unknown): BurnedIpEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<BurnedIpEntry>
  if (typeof item.ip !== "string" || typeof item.at !== "number" || typeof item.reason !== "string") return undefined
  const ip = identityOf(item.ip)
  if (!ip) return undefined
  return {
    ip,
    at: item.at,
    reason: item.reason,
    ...(typeof item.mode === "string" ? { mode: item.mode } : {}),
  }
}

/** Canonicalize legacy exact-IPv6 entries, merge duplicates, and drop expired burns. */
function normalizeBurned(entries: readonly BurnedIpEntry[], now: number): BurnedIpEntry[] {
  const byIdentity = new Map<string, BurnedIpEntry>()
  for (const entry of entries) {
    if (burnedExpiresAt(entry) <= now) continue
    const existing = byIdentity.get(entry.ip)
    if (!existing || entry.at >= existing.at) byIdentity.set(entry.ip, entry)
  }
  return [...byIdentity.values()].sort((a, b) => b.at - a.at).slice(0, MAX_BURNED)
}

function sanitizeUsage(value: unknown): IpUsageEntry | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as Partial<IpUsageEntry>
  if (typeof item.ip !== "string" || typeof item.requests !== "number" || typeof item.firstAt !== "number") return undefined
  return {
    ip: item.ip,
    requests: Math.max(0, Math.floor(item.requests)),
    tokens: typeof item.tokens === "number" && Number.isFinite(item.tokens) ? Math.max(0, Math.floor(item.tokens)) : 0,
    firstAt: item.firstAt,
    lastAt: typeof item.lastAt === "number" ? item.lastAt : item.firstAt,
    ...(typeof item.burnedAt === "number" ? { burnedAt: item.burnedAt } : {}),
  }
}

function readStore(now = Date.now()): Store {
  try {
    const raw = JSON.parse(readFileSync(historyPath(), "utf8")) as Partial<Store>
    const rotations = Array.isArray(raw.rotations)
      ? raw.rotations.map(sanitizeRotation).filter((item): item is RotationHistoryEntry => item !== undefined)
      : []
    const burned = Array.isArray(raw.burned)
      ? normalizeBurned(
          raw.burned.map(sanitizeBurned).filter((item): item is BurnedIpEntry => item !== undefined),
          now,
        )
      : []
    const usage = Array.isArray(raw.usage)
      ? raw.usage.map(sanitizeUsage).filter((item): item is IpUsageEntry => item !== undefined)
      : []
    return {
      rotations: rotations.slice(0, MAX_ROTATIONS),
      burned: burned.slice(0, MAX_BURNED),
      usage: usage.slice(0, MAX_USAGE),
    }
  } catch {
    return { rotations: [], burned: [], usage: [] }
  }
}

function writeStore(store: Store): void {
  const file = historyPath()
  mkdirSync(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  writeFileSync(temp, JSON.stringify(store, null, 2), "utf8")
  renameSync(temp, file)
}

export function rotationHistory(limit = 20, now = Date.now()): RotationHistoryEntry[] {
  return readStore(now).rotations.slice(0, Math.max(1, limit))
}

export function recordRotation(entry: RotationHistoryEntry, now = Date.now()): RotationHistoryEntry[] {
  const store = readStore(now)
  store.rotations = [entry, ...store.rotations].slice(0, MAX_ROTATIONS)
  writeStore(store)
  return store.rotations
}

export function burnedIps(now = Date.now()): BurnedIpEntry[] {
  return readStore(now).burned
}

export function isBurnedIp(ip: string | undefined | null, now = Date.now()): boolean {
  const identity = identityOf(ip ?? "")
  if (!identity) return false
  return readStore(now).burned.some((entry) => entry.ip === identity)
}

export function burnIp(ip: string | undefined | null, reason: string, mode?: string, now = Date.now()): BurnedIpEntry[] {
  const identity = identityOf(ip ?? "")
  if (!identity) return burnedIps(now)
  const store = readStore(now)
  const existing = store.burned.find((entry) => entry.ip === identity)
  if (existing) {
    existing.at = now
    existing.reason = reason
    if (mode) existing.mode = mode
  } else {
    store.burned.unshift({ ip: identity, at: now, reason, ...(mode ? { mode } : {}) })
  }
  store.burned = normalizeBurned(store.burned, now)
  // Keep the usage view's burned marker in sync, matching canonical identity
  // so legacy exact IPv6 usage rows still reflect their /64 burn.
  for (const usage of store.usage) {
    if (identityOf(usage.ip) === identity) usage.burnedAt = now
  }
  writeStore(store)
  return store.burned
}

export function clearBurnedIps(): void {
  const store = readStore()
  store.burned = []
  for (const entry of store.usage) delete entry.burnedAt
  writeStore(store)
}

export function ipUsage(now = Date.now()): IpUsageEntry[] {
  return readStore(now).usage
}

export function noteIpUsage(ip: string | undefined | null, options: { tokens?: number } = {}, now = Date.now()): void {
  if (!ip) return
  const store = readStore(now)
  const existing = store.usage.find((entry) => entry.ip === ip)
  if (existing) {
    existing.requests += 1
    if (options.tokens) existing.tokens += Math.max(0, Math.floor(options.tokens))
    existing.lastAt = now
  } else {
    store.usage.unshift({
      ip,
      requests: 1,
      tokens: options.tokens ? Math.max(0, Math.floor(options.tokens)) : 0,
      firstAt: now,
      lastAt: now,
    })
  }
  store.usage = store.usage.slice(0, MAX_USAGE)
  writeStore(store)
}

export function resetEgressHistory(): void {
  try {
    writeStore({ rotations: [], burned: [], usage: [] })
  } catch {
    /* ignore */
  }
}
