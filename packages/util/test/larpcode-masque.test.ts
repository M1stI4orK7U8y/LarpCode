import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  masqueConfigPath,
  rotateMasque,
  setupMasque,
  stopMasque,
  usqueListenerReady,
  usqueProxyArgs,
  usqueRegisterArgs,
  usqueRegisterFailureMessage,
} from "../src/larpcode-masque.js"
import { writePidRecord, readPidRecord } from "../src/larpcode-egress-supervisor.js"
import { warpStateDir } from "../src/larpcode-warp.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-masque-test-"))
const envKeys = ["XDG_DATA_HOME", "LARPCODE_USQUE_BIN", "LARPCODE_EGRESS_OWNER"] as const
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
  delete process.env.LARPCODE_USQUE_BIN
  delete process.env.LARPCODE_EGRESS_OWNER
})

describe("usque sidecar arguments and readiness marker", () => {
  test("registers into the app-scoped config and binds the proxy to loopback with credentials", () => {
    const configPath = masqueConfigPath("owner-a")
    expect(configPath).toBe(path.join(warpStateDir("owner-a"), "usque-config.json"))
    expect(usqueRegisterArgs(configPath)).toEqual(["register", "--accept-tos", "--config", configPath])

    const proxy = usqueProxyArgs({
      configPath,
      port: 43111,
      username: "proxy-user",
      password: "proxy-pass",
    })
    expect(proxy).toEqual([
      "l4-http-proxy",
      "--config",
      configPath,
      "--bind",
      "127.0.0.1",
      "--port",
      "43111",
      "--username",
      "proxy-user",
      "--password",
      "proxy-pass",
    ])
    expect(proxy).not.toContain("0.0.0.0")
  })

  test("only treats the usque listener log line as proxy readiness", () => {
    expect(usqueListenerReady("2026/12/22 10:00:00 L4 HTTP proxy listening on 127.0.0.1:43111\n")).toBe(true)
    expect(usqueListenerReady("starting registration")).toBe(false)
    expect(usqueListenerReady("")).toBe(false)
  })

  test("reports HTTPS interception without mislabeling it as a Cloudflare rate limit", () => {
    const detail =
      'Failed to register: failed to send request: Post "https://api.cloudflareclient.com/v0a4471/reg": http: server gave HTTP response to HTTPS client'
    const message = usqueRegisterFailureMessage(1, detail)
    expect(message).toContain("usque register failed (1)")
    expect(message).toContain("plain HTTP response")
    expect(message).toContain("intercepting api.cloudflareclient.com")
    expect(message).not.toMatch(/rate-limit/i)
    expect(usqueRegisterFailureMessage(1, "HTTP 429 Too Many Requests")).toContain(
      "Cloudflare is rate-limiting registrations",
    )
  })
})

describe("MASQUE lifecycle without a live Cloudflare connection", () => {
  test("reports the missing usque dependency when installs are skipped", async () => {
    const result = await setupMasque({ owner: "missing", skipDependencies: true })
    expect(result).toEqual({
      ok: false,
      step: "dependency",
      error: "Missing WARP MASQUE dependency: usque=missing",
    })
  })

  test("honors cancellation before registering or starting the proxy", async () => {
    process.env.LARPCODE_USQUE_BIN = process.execPath
    const result = await setupMasque({
      owner: "cancelled",
      skipDependencies: true,
      cancelled: () => true,
    })
    expect(result).toEqual({
      ok: false,
      step: "cancelled",
      error: "WARP setup was cancelled",
    })
    expect(fs.existsSync(path.join(warpStateDir("cancelled"), "usque.pid"))).toBe(false)

    const rotation = await rotateMasque({
      owner: "cancelled",
      skipDependencies: true,
      ipBefore: "2a09:bac5:50a:36e6::578:6",
      cancelled: () => true,
    })
    expect(rotation).toMatchObject({
      status: "failed",
      step: "cancelled",
      error: "WARP rotation was cancelled",
      ip_before: "2a09:bac5:50a:36e6::578:6",
    })
  })

  test("surfaces persisted registration backoff without launching usque", async () => {
    process.env.LARPCODE_USQUE_BIN = process.execPath
    const dir = warpStateDir("backoff")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "registration-backoff.json"),
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    const result = await setupMasque({ owner: "backoff", skipDependencies: true })
    if (result.ok) throw new Error("expected setup failure during registration backoff")
    expect(result).toMatchObject({
      ok: false,
      step: "register",
      retryAfterMs: expect.any(Number),
    })
    expect(result.error).toContain("usque register is cooling down after Cloudflare rate limiting")
    expect(result.error).toContain("switch the WARP protocol to WireGuard")
    expect(fs.existsSync(path.join(dir, "usque.pid"))).toBe(false)
  })

  test("stopMasque removes a stale pid record for its owner", async () => {
    const pidFile = path.join(warpStateDir("stop"), "usque.pid")
    fs.mkdirSync(path.dirname(pidFile), { recursive: true })
    writePidRecord(pidFile, {
      childPid: 999_999_999,
      configPath: path.join(warpStateDir("stop"), "usque-config.json"),
      command: "usque",
      kind: "masque",
    })
    expect(readPidRecord(pidFile)?.kind).toBe("masque")

    await stopMasque("stop")
    expect(fs.existsSync(pidFile)).toBe(false)
  })
})
