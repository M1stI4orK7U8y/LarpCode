import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_WARP_ENDPOINT,
  LEGACY_WARP_ENDPOINTS,
  REGISTRATION_BACKOFF_MS,
  WARP_ENDPOINTS,
  WARP_KEEPALIVE_SECS,
  WARP_MTU,
  chooseWarpEndpoint,
  classifyRegistrationFailure,
  clearRegistrationBackoff,
  isRegistrationRateLimit,
  noteRegistrationBackoff,
  readRegistrationBackoff,
  registrationBackoffRemaining,
  rewriteWarpEndpoint,
  tuneWarpProfile,
  validWarpEndpoint,
  warpEndpointPool,
} from "../src/larpcode-warp-pool.js"

const savedEnv = process.env.LARPCODE_WARP_ENDPOINTS
const tempDirs: string[] = []

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-warp-pool-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  if (savedEnv === undefined) delete process.env.LARPCODE_WARP_ENDPOINTS
  else process.env.LARPCODE_WARP_ENDPOINTS = savedEnv
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("WARP endpoint pool", () => {
  test("exports tuned WireGuard constants and a superset of the legacy endpoints", () => {
    expect(WARP_MTU).toBe(1280)
    expect(WARP_KEEPALIVE_SECS).toBe(15)
    expect(DEFAULT_WARP_ENDPOINT).toBe("engage.cloudflareclient.com:2408")
    expect(WARP_ENDPOINTS.length).toBeGreaterThan(LEGACY_WARP_ENDPOINTS.length)
    for (const endpoint of LEGACY_WARP_ENDPOINTS) expect(WARP_ENDPOINTS).toContain(endpoint)
    for (const endpoint of WARP_ENDPOINTS) expect(validWarpEndpoint(endpoint), endpoint).toBe(true)
  })

  test("validates host:port endpoints including bracketed IPv6", () => {
    expect(validWarpEndpoint("engage.cloudflareclient.com:2408")).toBe(true)
    expect(validWarpEndpoint("162.159.192.1:2408")).toBe(true)
    expect(validWarpEndpoint(" [2606:4700:110:8a36::1]:2408 ")).toBe(true)
    expect(validWarpEndpoint("162.159.192.1")).toBe(false)
    expect(validWarpEndpoint("162.159.192.1:0")).toBe(false)
    expect(validWarpEndpoint("162.159.192.1:65536")).toBe(false)
    expect(validWarpEndpoint("host with space:2408")).toBe(false)
    expect(validWarpEndpoint(":2408")).toBe(false)
    expect(validWarpEndpoint("")).toBe(false)
  })

  test("uses LARPCODE_WARP_ENDPOINTS override and falls back when it has no valid entries", () => {
    delete process.env.LARPCODE_WARP_ENDPOINTS
    expect(warpEndpointPool()).toEqual([...WARP_ENDPOINTS])

    process.env.LARPCODE_WARP_ENDPOINTS = "203.0.113.1:2408, bogus, 203.0.113.2:500"
    expect(warpEndpointPool()).toEqual(["203.0.113.1:2408", "203.0.113.2:500"])

    process.env.LARPCODE_WARP_ENDPOINTS = "nope, also-nope"
    expect(warpEndpointPool()).toEqual([...WARP_ENDPOINTS])
  })

  test("chooses endpoints deterministically from random values and handles an empty pool", () => {
    const pool = ["a.example:1", "b.example:2", "c.example:3"]
    expect(chooseWarpEndpoint(() => 0, pool)).toBe("a.example:1")
    expect(chooseWarpEndpoint(() => 0.5, pool)).toBe("b.example:2")
    expect(chooseWarpEndpoint(() => 0.9999, pool)).toBe("c.example:3")
    expect(chooseWarpEndpoint(() => 1.5, pool)).toBe("c.example:3")
    expect(chooseWarpEndpoint(() => -1, pool)).toBe("a.example:1")
    expect(chooseWarpEndpoint(() => 0.5, [])).toBe(DEFAULT_WARP_ENDPOINT)
  })
})

describe("WARP profile rewriting", () => {
  const profile = [
    "[Interface]",
    "PrivateKey = private-key",
    "Address = 172.16.0.2/32",
    "DNS = 1.1.1.1",
    "",
    "[Peer]",
    "PublicKey = public-key",
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "Endpoint = engage.cloudflareclient.com:2408",
    "",
  ].join("\n")

  test("rewrites only the Peer endpoint and ignores invalid endpoints", () => {
    const rewritten = rewriteWarpEndpoint(profile, "162.159.192.1:500")
    expect(rewritten).toContain("[Peer]\nPublicKey = public-key\nAllowedIPs = 0.0.0.0/0, ::/0\nEndpoint = 162.159.192.1:500")
    expect(rewritten.match(/Endpoint =/g)).toHaveLength(1)
    expect(rewriteWarpEndpoint(profile, "invalid")).toBe(profile)
    expect(rewriteWarpEndpoint("[Interface]\nPrivateKey = x\n", "162.159.192.1:500")).toBe(
      "[Interface]\nPrivateKey = x\n",
    )
  })

  test("tunes MTU, keepalive, and endpoint, strips legacy health pings, and avoids duplicate keys", () => {
    const tuned = tuneWarpProfile(
      [
        "[Interface]",
        "PrivateKey = private-key",
        "MTU = 1420",
        "CheckAlive = 1.1.1.1",
        "CheckAliveInterval = 5",
        "Address = 172.16.0.2/32",
        "",
        "[Peer]",
        "PublicKey = public-key",
        "PersistentKeepalive = 0",
        "Endpoint = engage.cloudflareclient.com:2408",
        "",
      ].join("\n"),
      "162.159.195.1:2408",
    )
    expect(tuned).toContain("MTU = 1280")
    expect(tuned).not.toContain("MTU = 1420")
    expect(tuned).not.toContain("CheckAlive")
    expect(tuned).toContain("PersistentKeepalive = 15")
    expect(tuned).not.toContain("PersistentKeepalive = 0")
    expect(tuned).toContain("Endpoint = 162.159.195.1:2408")
    expect(tuned.match(/Endpoint =/g)).toHaveLength(1)
    expect(tuned.match(/MTU =/g)).toHaveLength(1)

    const withoutEndpoint = tuneWarpProfile(profile)
    expect(withoutEndpoint).toContain("Endpoint = engage.cloudflareclient.com:2408")
    expect(withoutEndpoint).not.toContain("CheckAlive")
  })
})

describe("WARP registration backoff", () => {
  test("persists backoff atomically, expires it, and clears it", () => {
    const dir = tempDir()
    const now = 1_700_000_000_000
    expect(readRegistrationBackoff(dir, now)).toBeUndefined()
    expect(registrationBackoffRemaining(dir, now)).toBe(0)

    const record = noteRegistrationBackoff(dir, now, 60_000, "HTTP 429")
    expect(record).toEqual({ at: now, until: now + 60_000, reason: "HTTP 429" })
    expect(readRegistrationBackoff(dir, now + 1_000)).toEqual(record)
    expect(registrationBackoffRemaining(dir, now + 1_000)).toBe(59_000)
    expect(fs.statSync(path.join(dir, "registration-backoff.json")).isFile()).toBe(true)

    expect(readRegistrationBackoff(dir, now + 60_000)).toBeUndefined()
    expect(registrationBackoffRemaining(dir, now + 60_000)).toBe(0)

    clearRegistrationBackoff(dir)
    expect(readRegistrationBackoff(dir, now + 1_000)).toBeUndefined()
  })

  test("defaults to a 15 minute backoff, clamps short durations, and ignores corrupt files", () => {
    const dir = tempDir()
    const now = 1_700_000_000_000
    const record = noteRegistrationBackoff(dir, now)
    expect(record.until - record.at).toBe(REGISTRATION_BACKOFF_MS)
    expect(REGISTRATION_BACKOFF_MS).toBe(15 * 60_000)

    const short = noteRegistrationBackoff(dir, now, 10)
    expect(short.until - short.at).toBe(1_000)

    fs.writeFileSync(path.join(dir, "registration-backoff.json"), "{broken", "utf8")
    expect(readRegistrationBackoff(dir, now)).toBeUndefined()
    fs.writeFileSync(path.join(dir, "registration-backoff.json"), JSON.stringify({ until: "soon" }), "utf8")
    expect(readRegistrationBackoff(dir, now)).toBeUndefined()
  })

  test("detects Cloudflare registration rate limits", () => {
    expect(isRegistrationRateLimit("HTTP 429 Too Many Requests")).toBe(true)
    expect(isRegistrationRateLimit("rate-limited by Cloudflare")).toBe(true)
    expect(isRegistrationRateLimit("rate limit exceeded")).toBe(true)
    expect(isRegistrationRateLimit("please try again later")).toBe(true)
    expect(isRegistrationRateLimit("wgcf register failed: connection refused")).toBe(false)
    expect(isRegistrationRateLimit("")).toBe(false)
  })

  test("classifies plain-HTTP TLS interception separately from Cloudflare rate limits", () => {
    const exactError =
      'Failed to register: failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    expect(classifyRegistrationFailure(exactError)).toBe("https-interception")
    expect(classifyRegistrationFailure("proxyconnect tcp: tls: first record does not look like a TLS handshake")).toBe(
      "https-interception",
    )
    expect(
      classifyRegistrationFailure(
        "proxyconnect tcp: dial tcp 127.0.0.1:7890: connectex: No connection could be made",
      ),
    ).toBe("proxy")
    expect(classifyRegistrationFailure("HTTP 429 Too Many Requests")).toBe("rate-limit")
    expect(classifyRegistrationFailure("wgcf register failed: connection refused")).toBe("other")
  })
})
