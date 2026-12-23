// Cloudflare WARP endpoint pool, profile tuning, and registration backoff.
//
// Cloudflare exposes several anycast WireGuard endpoints/ports. wgcf writes a
// single `engage.cloudflareclient.com:2408` endpoint, which can be blocked or
// slow on some networks; rotating across the known anycast endpoints keeps a
// fresh registration usable. Profiles also get a conservative MTU (1280) and a
// 15 second keepalive so the userspace tunnel survives NAT timeouts.
//
// Older LarpCode builds wrote wireproxy's `CheckAlive` / `CheckAliveInterval`
// health pings into the profile. Those ICMP pings can time out while the
// tunnel itself is healthy (and make wireproxy leak ping sockets), so tuning
// strips them and readiness is proven with the WireGuard handshake log plus a
// real HTTPS trace through the proxy instead.
//
// Registration can be rate-limited (HTTP 429). The backoff timestamp persists
// in the owner's WARP state directory so a restart cannot hammer Cloudflare.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export const WARP_MTU = 1280
export const WARP_KEEPALIVE_SECS = 15
export const DEFAULT_WARP_ENDPOINT = "engage.cloudflareclient.com:2408"

/** Cloudflare anycast WireGuard endpoints observed in the wild. */
export const WARP_ENDPOINTS = [
  "162.159.192.1:2408",
  "162.159.195.1:2408",
  "162.159.192.1:4198",
  "162.159.192.1:1701",
  "188.114.97.1:4500",
  "162.159.192.1:4500",
  "162.159.193.1:2408",
  "188.114.96.1:2408",
  "162.159.192.1:500",
  "162.159.193.1:500",
  "162.159.193.1:4500",
  "162.159.192.1:854",
] as const

/** The four endpoints the older LarpCode builds tried in order. */
export const LEGACY_WARP_ENDPOINTS = [
  "162.159.192.1:2408",
  "162.159.192.1:500",
  "162.159.192.1:1701",
  "162.159.192.1:4500",
] as const

export const REGISTRATION_BACKOFF_MS = 15 * 60_000

const ENDPOINT_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):\d{1,5}$/

export function validWarpEndpoint(value: string): boolean {
  const trimmed = value.trim()
  if (!ENDPOINT_PATTERN.test(trimmed)) return false
  const port = Number(trimmed.slice(trimmed.lastIndexOf(":") + 1))
  return Number.isInteger(port) && port > 0 && port <= 65_535
}

/** Endpoint pool, with `LARPCODE_WARP_ENDPOINTS` (comma separated) as an override. */
export function warpEndpointPool(): string[] {
  const env = process.env.LARPCODE_WARP_ENDPOINTS
  if (env !== undefined) {
    const custom = env
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value.length > 0 && validWarpEndpoint(value))
    if (custom.length > 0) return custom
  }
  return [...WARP_ENDPOINTS]
}

/** Pick one endpoint from the pool. Random by default; injectable for tests. */
export function chooseWarpEndpoint(random: () => number = Math.random, pool = warpEndpointPool()): string {
  if (pool.length === 0) return DEFAULT_WARP_ENDPOINT
  const index = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)))
  return pool[index]!
}

function sectionRange(lines: string[], name: string): { start: number; end: number } | undefined {
  const header = new RegExp(`^\\s*\\[${name}\\]\\s*$`)
  const start = lines.findIndex((line) => header.test(line))
  if (start === -1) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index++) {
    if (/^\s*\[[^\]]+\]\s*$/.test(lines[index]!)) {
      end = index
      break
    }
  }
  return { start, end }
}

function upsertLine(lines: string[], section: { start: number; end: number }, key: string, value: string): void {
  const pattern = new RegExp(`^\\s*${key}\\s*=`, "i")
  for (let index = section.start + 1; index < section.end; index++) {
    if (pattern.test(lines[index]!)) {
      lines[index] = `${key} = ${value}`
      return
    }
  }
  // Insert after the last non-empty line in the section so blank separators
  // between sections stay intact.
  let insertAt = section.end
  while (insertAt > section.start + 1 && lines[insertAt - 1]!.trim() === "") insertAt--
  lines.splice(insertAt, 0, `${key} = ${value}`)
}

/** Rewrite the WireGuard `Endpoint` in a wgcf profile. */
export function rewriteWarpEndpoint(profile: string, endpoint: string): string {
  if (!validWarpEndpoint(endpoint)) return profile
  const lines = profile.split(/\r?\n/)
  const peer = sectionRange(lines, "Peer")
  if (!peer) return profile
  upsertLine(lines, peer, "Endpoint", endpoint.trim())
  return lines.join("\n")
}

/**
 * Apply LarpCode's WireGuard tuning: MTU 1280, 15s keepalive, and the chosen
 * endpoint. Existing values are replaced, not appended, and legacy wireproxy
 * `CheckAlive` / `CheckAliveInterval` health-check keys are stripped.
 */
export function tuneWarpProfile(profile: string, endpoint?: string): string {
  const lines = profile
    .split(/\r?\n/)
    .filter((line) => !/^\s*CheckAlive(?:Interval)?\s*=/i.test(line))
  const iface = sectionRange(lines, "Interface")
  if (iface) {
    upsertLine(lines, iface, "MTU", String(WARP_MTU))
  }
  const peer = sectionRange(lines, "Peer")
  if (peer) {
    upsertLine(lines, peer, "PersistentKeepalive", String(WARP_KEEPALIVE_SECS))
    if (endpoint && validWarpEndpoint(endpoint)) upsertLine(lines, peer, "Endpoint", endpoint.trim())
  }
  return lines.join("\n")
}

export type RegistrationBackoff = {
  readonly until: number
  readonly at: number
  readonly reason?: string
}

function backoffFile(dir: string): string {
  return join(dir, "registration-backoff.json")
}

export function readRegistrationBackoff(dir: string, now = Date.now()): RegistrationBackoff | undefined {
  try {
    const file = backoffFile(dir)
    if (!existsSync(file)) return undefined
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<RegistrationBackoff>
    if (typeof value.until !== "number" || !Number.isFinite(value.until)) return undefined
    if (value.until <= now) return undefined
    return {
      until: value.until,
      at: typeof value.at === "number" ? value.at : now,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    }
  } catch {
    return undefined
  }
}

export function registrationBackoffRemaining(dir: string, now = Date.now()): number {
  const backoff = readRegistrationBackoff(dir, now)
  return backoff ? Math.max(0, backoff.until - now) : 0
}

export function noteRegistrationBackoff(
  dir: string,
  now = Date.now(),
  durationMs = REGISTRATION_BACKOFF_MS,
  reason?: string,
): RegistrationBackoff {
  const record: RegistrationBackoff = {
    at: now,
    until: now + Math.max(1_000, Math.floor(durationMs)),
    ...(reason ? { reason } : {}),
  }
  try {
    mkdirSync(dir, { recursive: true })
    const file = backoffFile(dir)
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 })
    const { renameSync } = require("node:fs") as typeof import("node:fs")
    renameSync(temp, file)
  } catch {
    /* best effort; in-memory callers still see the failure */
  }
  return record
}

export function clearRegistrationBackoff(dir: string): void {
  try {
    rmSync(backoffFile(dir), { force: true })
  } catch {
    /* ignore */
  }
}

/** wgcf reports Cloudflare's 429 / rate limit as text on stderr or stdout. */
export function isRegistrationRateLimit(text: string): boolean {
  return /\b429\b|too many requests|rate[ -]?limit|try again later/i.test(text)
}

export type RegistrationFailureKind = "rate-limit" | "https-interception" | "proxy" | "other"

const HTTPS_INTERCEPTION =
  /http: server gave HTTP response to HTTPS client|first record does not look like a TLS handshake/i
const PROXY_CONNECT_FAILURE = /proxyconnect tcp:/i

/**
 * Distinguish Cloudflare rate limits from local TLS/proxy interception so a
 * broken proxy path never starts the 15-minute registration backoff or gets
 * mislabeled as Cloudflare throttling.
 */
export function classifyRegistrationFailure(text: string): RegistrationFailureKind {
  if (HTTPS_INTERCEPTION.test(text)) return "https-interception"
  if (PROXY_CONNECT_FAILURE.test(text)) return "proxy"
  if (isRegistrationRateLimit(text)) return "rate-limit"
  return "other"
}
