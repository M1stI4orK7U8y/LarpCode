import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  WARP_VERSIONS,
  parseTrace,
  portTaken,
  probeWarpReadyz,
  probeWarpTrace,
  randomCredential,
  renderWireproxyConfig,
  restoredWarpRotation,
  rotateWarp,
  waitForWarpTrace,
  warpHandshakeSeen,
  warpHandshakeTimedOut,
  warpHandshakeUnanswered,
  warpIdentityRejection,
  warpRotationStatus,
  wgcfRegisterFailureMessage,
  wireproxyRunArgs,
  wireproxyTestArgs,
} from "../src/larpcode-warp.js"
import { burnIp, clearBurnedIps } from "../src/larpcode-egress-history.js"
import { larpcodeDataDir } from "../src/larpcode-egress-state.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-warp-test-"))
const envKeys = ["XDG_DATA_HOME", "LARPCODE_WIREPROXY_BIN", "LARPCODE_WGCF_BIN", "LARPCODE_EGRESS_OWNER"] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  delete process.env.LARPCODE_WIREPROXY_BIN
  delete process.env.LARPCODE_WGCF_BIN
  delete process.env.LARPCODE_EGRESS_OWNER
})

describe("WARP profile and wireproxy config", () => {
  test("detects the handshake response and treats a failed handshake without a response as unanswered", () => {
    expect(warpHandshakeSeen("DEBUG peer - Received handshake response\n")).toBe(true)
    expect(warpHandshakeSeen("DEBUG peer - Sending handshake initiation\n")).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n")).toBe(
      true,
    )
    expect(
      warpHandshakeUnanswered(
        "DEBUG peer - Handshake did not complete after 5 seconds\nDEBUG peer - Received handshake response\n",
      ),
    ).toBe(false)
    expect(warpHandshakeUnanswered("DEBUG peer - Sending handshake initiation\n")).toBe(false)
  })

  test("treats a missed handshake as unanswered only after the retry grace window", () => {
    const missed = "DEBUG peer - Handshake did not complete after 5 seconds, retrying (try 2)\n"
    expect(warpHandshakeTimedOut(missed, 4_900)).toBe(false)
    expect(warpHandshakeTimedOut(missed, 5_001)).toBe(true)
    expect(
      warpHandshakeTimedOut(`${missed}DEBUG peer - Received handshake response\n`, 9_000),
    ).toBe(false)
    expect(warpHandshakeTimedOut("DEBUG peer - Sending handshake initiation\n", 9_000)).toBe(false)
  })

  test("detects wireproxy listener port conflicts from Unix and Windows text", () => {
    expect(portTaken("listen tcp 127.0.0.1:40001: bind: address already in use")).toBe(true)
    expect(
      portTaken("bind: Only one usage of each socket address (protocol/network address/port) is normally permitted."),
    ).toBe(true)
    expect(portTaken("Handshake did not complete after 5 seconds")).toBe(false)
  })

  test("renders loopback-only [http] and [Socks5] listeners with distinct ports and credentials", () => {
    const config = renderWireproxyConfig({
      profilePath: "/state/wgcf-profile.conf",
      httpPort: 41001,
      socksPort: 41002,
      httpUsername: "http-user",
      httpPassword: "http-pass",
      socksUsername: "socks-user",
      socksPassword: "socks-pass",
    })
    expect(config).toBe(
      [
        "WGConfig = /state/wgcf-profile.conf",
        "[http]",
        "BindAddress = 127.0.0.1:41001",
        "Username = http-user",
        "Password = http-pass",
        "[Socks5]",
        "BindAddress = 127.0.0.1:41002",
        "Username = socks-user",
        "Password = socks-pass",
        "",
      ].join("\n"),
    )
    expect(config).not.toContain("0.0.0.0")
    expect(config).not.toContain("::")
  })

  test("config test uses -n and never starts a SOCKS-only or daemonized tunnel", () => {
    expect(wireproxyTestArgs("/state/wireproxy.conf")).toEqual(["-c", "/state/wireproxy.conf", "-n"])
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-s")
    expect(wireproxyTestArgs("/state/wireproxy.conf")).not.toContain("-d")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).toEqual([
      "-c",
      "/state/wireproxy.conf",
      "-i",
      "127.0.0.1:41003",
    ])
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-s")
    expect(wireproxyRunArgs("/state/wireproxy.conf", 41003)).not.toContain("-d")
    expect(WARP_VERSIONS).toEqual({ wireproxy: "1.1.3", wgcf: "2.3.1" })
  })

  test("randomCredential produces unique 24-character base64url tokens", () => {
    const tokens = new Set(Array.from({ length: 32 }, () => randomCredential()))
    expect(tokens.size).toBe(32)
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/)
    }
  })

  test("reports wgcf HTTPS interception without mislabeling it as a Cloudflare rate limit", () => {
    const detail =
      'failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    const message = wgcfRegisterFailureMessage(1, detail)
    expect(message).toContain("wgcf register failed (1)")
    expect(message).toContain("plain HTTP response")
    expect(message).not.toMatch(/rate-limit/i)
    expect(wgcfRegisterFailureMessage(1, "HTTP 429 Too Many Requests")).toContain(
      "Cloudflare is rate-limiting registrations",
    )
  })
})

describe("WARP readiness and trace probes", () => {
  test("parseTrace reads ip and warp from CRLF or LF trace output", () => {
    expect(parseTrace("fl=1\nh=www.cloudflare.com\nip=203.0.113.7\nwarp=on\n")).toEqual({
      ip: "203.0.113.7",
      warp: "on",
    })
    expect(parseTrace("ip=198.51.100.2\r\nwarp=off\r\n")).toEqual({ ip: "198.51.100.2", warp: "off" })
    expect(parseTrace("")).toEqual({ ip: undefined, warp: undefined })
  })

  test("probeWarpReadyz requires HTTP 200 on loopback with proxy disabled", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const ok = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init as Record<string, unknown> })
      return new Response("ok", { status: 200 })
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, ok)).toBe(true)
    expect(calls[0]?.url).toBe("http://127.0.0.1:41003/readyz")
    expect(calls[0]?.init).toMatchObject({ proxy: false })

    const notReady = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, notReady)).toBe(false)

    const offline = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch
    expect(await probeWarpReadyz(41003, 500, offline)).toBe(false)
  })

  test("probeWarpTrace requires warp=on and an exit IP through the HTTP proxy", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = []
    const respond = (body: string, status = 200) =>
      (async (url: string, init?: RequestInit) => {
        calls.push({ url, init: init as Record<string, unknown> })
        return new Response(body, { status })
      }) as unknown as typeof fetch

    const proxy = "http://user:pass@127.0.0.1:41001"
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=on\n"))).toEqual({
      ok: true,
      ip: "203.0.113.9",
      warpOn: true,
    })
    expect(calls[0]?.url).toBe("https://www.cloudflare.com/cdn-cgi/trace")
    expect(calls[0]?.init).toMatchObject({ proxy, redirect: "follow" })

    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=off\n"))).toEqual({
      ok: false,
      error: "Tunnel is up but Cloudflare reports warp=off",
      warp: "off",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("ip=203.0.113.9\nwarp=plus\n"))).toMatchObject({
      ok: false,
      warp: "plus",
      ip: "203.0.113.9",
    })
    expect(await probeWarpTrace(proxy, 500, respond("warp=on\n"))).toEqual({
      ok: false,
      error: "Tunnel trace did not report an exit IP",
      warp: "on",
    })
    expect(await probeWarpTrace(proxy, 500, respond("error", 502))).toEqual({
      ok: false,
      error: "trace returned HTTP 502",
    })
    const offline = (async () => {
      throw new Error("proxy refused")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, offline)).toEqual({
      ok: false,
      error: "trace probe failed: proxy refused",
    })
    const timedOut = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOut)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
    const timedOutMessage = (async () => {
      throw new Error("The operation timed out.")
    }) as unknown as typeof fetch
    expect(await probeWarpTrace(proxy, 500, timedOutMessage)).toEqual({
      ok: false,
      error: "trace probe timed out",
    })
  })

  test("waitForWarpTrace retries transient failures until the tunnel carries warp=on traffic", async () => {
    let attempts = 0
    const flaky = (async () => {
      attempts += 1
      if (attempts < 3) return new Response("error", { status: 502 })
      return new Response("ip=203.0.113.12\nwarp=on\n", { status: 200 })
    }) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 1_000, flaky, { retryDelayMs: 5, attemptTimeoutMs: 100 }),
    ).toEqual({ ok: true, ip: "203.0.113.12", warpOn: true })
    expect(attempts).toBe(3)

    const failing = (async () => new Response("error", { status: 502 })) as unknown as typeof fetch
    expect(
      await waitForWarpTrace("http://127.0.0.1:41001", 40, failing, { retryDelayMs: 5, attemptTimeoutMs: 20 }),
    ).toEqual({ ok: false, error: "trace returned HTTP 502" })
  })
})

describe("WARP rotation classification", () => {
  test.each([
    ["rotated", "203.0.113.10", "203.0.113.20"],
    ["same_ip", "203.0.113.10", "203.0.113.10"],
    ["rotated", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6"],
    ["same_ip", "2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e"],
    ["unverified", null, "203.0.113.20"],
    ["unverified", "203.0.113.10", null],
    ["unverified", undefined, undefined],
  ] as const)("classifies %s for %s -> %s", (expected, before, after) => {
    expect(warpRotationStatus(before, after)).toBe(expected)
  })

  test("rejects the same IPv6 /64, burned /64 prefixes, and burned IPv4 addresses", () => {
    const now = Date.UTC(2026, 11, 22, 10, 0, 0)
    try {
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:509:2e6::4a:8e", { now }),
      ).toMatchObject({ step: "same-ip" })
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:6", { now }),
      ).toBeUndefined()

      burnIp("2a09:bac5:50a:36e6::578:6", "quota limit", "warp", now)
      expect(
        warpIdentityRejection("2a09:bac5:509:2e6::4a:6f", "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })
      expect(
        warpIdentityRejection(null, "2a09:bac5:50a:36e6::578:99", { now }),
      ).toMatchObject({ step: "burned" })

      burnIp("203.0.113.9", "quota limit", "warp", now)
      expect(warpIdentityRejection("203.0.113.5", "203.0.113.9", { now })).toMatchObject({ step: "burned" })
    } finally {
      clearBurnedIps()
    }
  })
})

describe("WARP rotation failure honesty", () => {
  test("reports failed registration without claiming a new IP and keeps ip_before", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-fail", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy.exe")
    const fakeWgcf = path.join(root, "wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-fail",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      readyTimeoutMs: 500,
      traceTimeoutMs: 500,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("register")
    expect(outcome.ip_before).toBe("203.0.113.55")
    expect(outcome.steps[0]).toBe("ip_before=203.0.113.55")
    expect(outcome.steps).toContain("register fresh wgcf identity")
    expect(outcome.steps).not.toContain("stop current tunnel")
    expect(outcome.steps.some((line) => line.startsWith("register failed step=register"))).toBe(true)
    expect(outcome.steps.some((line) => line.startsWith("ip_after="))).toBe(false)
    expect(outcome.error).toContain("wgcf register failed")
    expect(outcome.keptPrevious).toBeUndefined()
  })

  test("keeps the live tunnel running when fresh registration fails before rotation stops it", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-live", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-live.exe")
    const fakeWgcf = path.join(root, "wgcf-live.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    })
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve())
        child.once("error", reject)
      })
      fs.writeFileSync(
        path.join(dir, "wireproxy.pid"),
        JSON.stringify({
          childPid: child.pid,
          command: fakeWireproxy,
          configPath: path.join(dir, "wireproxy.conf"),
        }),
      )
      const outcome = await rotateWarp({
        owner: "owner-live",
        ipBefore: "203.0.113.55",
        skipDependencies: true,
        log: () => undefined,
        readyTimeoutMs: 500,
        traceTimeoutMs: 500,
      })
      expect(outcome.status).toBe("failed")
      if (outcome.status !== "failed") throw new Error("expected failed outcome")
      expect(outcome.keptPrevious).toBe(true)
      expect(outcome.tunnel).toBeUndefined()
      expect(outcome.steps).not.toContain("stop current tunnel")
      expect(() => process.kill(child.pid!, 0)).not.toThrow()
    } finally {
      try {
        child.kill()
      } catch {
        /* already exited */
      }
    }
  })

  test("rotation cancelled before registering stops immediately", async () => {
    const dir = path.join(larpcodeDataDir(), "egress", "owner-cancel", "warp")
    fs.mkdirSync(dir, { recursive: true })
    const fakeWireproxy = path.join(root, "wireproxy-cancel.exe")
    const fakeWgcf = path.join(root, "wgcf-cancel.exe")
    fs.writeFileSync(fakeWireproxy, "not an executable")
    fs.writeFileSync(fakeWgcf, "not an executable")
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf

    const outcome = await rotateWarp({
      owner: "owner-cancel",
      ipBefore: "203.0.113.55",
      skipDependencies: true,
      log: () => undefined,
      cancelled: () => true,
    })
    expect(outcome).toMatchObject({
      status: "failed",
      step: "cancelled",
      error: "WARP rotation was cancelled",
      ip_before: "203.0.113.55",
    })
    expect(outcome.steps).toEqual(["ip_before=203.0.113.55"])
  })
})

describe("restored WARP rotation outcome", () => {
  const tunnel = (exitIp: string) =>
    ({
      dir: "/state",
      configPath: "/state/wireproxy.conf",
      pidFile: "/state/wireproxy.pid",
      logPath: "/state/wireproxy.log",
      httpPort: 41001,
      socksPort: 41002,
      healthPort: 41003,
      username: "u:p",
      password: "p",
      httpUrl: "http://u:p@127.0.0.1:41001",
      socksUrl: "socks5://u:p@127.0.0.1:41002",
      exitIp,
    }) as const

  test("a restored previous profile on a fresh identity counts as a successful rotation", () => {
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:50c:1937::283:17") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      undefined,
      [],
      undefined,
    )
    expect(outcome).toMatchObject({
      status: "rotated",
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      ip_after: "2a09:bac5:50c:1937::283:17",
    })
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:50c:1937::283:17")
    expect(outcome.steps).toContain("previous profile has a fresh identity")
    expect(outcome.steps).toContain("ip_after=2a09:bac5:50c:1937::283:17")
  })

  test("a restored previous profile on the same or a burned identity keeps the tunnel and reports failure", () => {
    const rejection = {
      step: "same-ip" as const,
      error: "WARP returned the same egress IPv6 /64 prefix (2a09:bac5:509:2e6::) as before rotation.",
    }
    const outcome = restoredWarpRotation(
      "2a09:bac5:509:2e6::4a:6f",
      tunnel("2a09:bac5:509:2e6::4a:8e") as never,
      { step: "burned", error: "fresh profile landed on a burned prefix" },
      120_000,
      [],
      rejection,
    )
    expect(outcome).toMatchObject({
      status: "failed",
      step: "burned",
      keptPrevious: true,
      retryAfterMs: 120_000,
      ip_before: "2a09:bac5:509:2e6::4a:6f",
      tunnel: { exitIp: "2a09:bac5:509:2e6::4a:8e" },
    })
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.error).toContain("previous WARP connection is still on")
    expect(outcome.steps).toContain("previous restored ip=2a09:bac5:509:2e6::4a:8e")
    expect(outcome.steps).not.toContain("previous profile has a fresh identity")
  })
})
