import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-egress-service-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_EGRESS_OWNER",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_TOR_BIN",
  "LARPCODE_DIAG",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const service = await import("@opencode/core/larpcode-egress-service")
const state = await import("@opencode/util/larpcode-egress-state")
const router = await import("@opencode/util/larpcode-egress-router")
const rotation = await import("@opencode/util/larpcode-rotation-limit")

const originalArgv = [...process.argv]

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  router.uninstallGlobalEgressFetch()
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(async () => {
  process.argv.splice(0, process.argv.length, ...originalArgv)
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.XDG_DATA_HOME = root
  router.uninstallGlobalEgressFetch()
  state.resetEgressSnapshot()
  state.setRawFetch(undefined)
  rotation.resetRotationLimit()
  service._resetEgressServiceForTests()
})

afterEach(async () => {
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  state.resetEgressSnapshot()
  state.setRawFetch(undefined)
  rotation.resetRotationLimit()
  router.uninstallGlobalEgressFetch()
})

function rotationsFile(): string {
  return path.join(root, "opencode", "larpcode", "egress", "rotations.json")
}

function writeFullRotationCap(count: number) {
  fs.mkdirSync(path.dirname(rotationsFile()), { recursive: true })
  const now = Date.now()
  const timestamps = Array.from({ length: count }, (_, index) => now - index * 1_000)
  fs.writeFileSync(rotationsFile(), JSON.stringify({ timestamps }), "utf8")
}

describe("egress service ownership and modes", () => {
  test("owner prefers env, then --service, then the CLI pid", () => {
    expect(service.egressOwner()).toBe(`cli-${process.pid}`)
    service._resetEgressServiceForTests()
    process.argv.push("--service")
    expect(service.egressOwner()).toBe("desktop")
    service._resetEgressServiceForTests()
    process.env.LARPCODE_EGRESS_OWNER = "custom-owner"
    expect(service.egressOwner()).toBe("custom-owner")
  })

  test("Direct starts off, installs the routed fetch, and exposes no credentials", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    expect(await service.startEgressService()).toEqual({ mode: "direct", phase: "off" })
    expect(service.getEgressState()).toEqual({ mode: "direct", phase: "off" })
    const descriptor = service.getClientDescriptor()
    expect(descriptor).toMatchObject({ mode: "direct", phase: "off", ready: false })
    expect(descriptor.warp).toBeUndefined()
    expect(descriptor.tor).toBeUndefined()
    expect(router.isRoutedFetch(globalThis.fetch)).toBe(true)
    expect(await service.startEgressService()).toEqual({ mode: "direct", phase: "off" })
  })

  test("applyEgressMode direct stops tunnels and preserves the last rotation record", async () => {
    const lastRotation = { status: "rotated", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: 10 }
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      lastRotation,
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    const result = await service.applyEgressMode("direct")
    expect(result).toEqual({ ok: true, state: { mode: "direct", phase: "off", lastRotation } })
    expect(service.getClientDescriptor().ready).toBe(false)
  })

  test("stopEgress keeps the selected mode failed closed and reports honest copy", async () => {
    const direct = await service.stopEgress()
    expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })

    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    const warp = await service.stopEgress()
    expect(warp.ok).toBe(true)
    expect(warp.state).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "Stopped",
      error: "WARP is stopped. Open Network settings to start it or switch to Direct.",
      retryable: true,
    })

    state.setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      exitIp: "198.51.100.2",
      tor: {
        socksUrl: "socks5://127.0.0.1:42001",
        httpUrl: "http://127.0.0.1:42003",
        controlPort: 42002,
        exitIp: "198.51.100.2",
      },
    })
    const tor = await service.stopEgress()
    expect(tor.state).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "Stopped",
      error: "Tor is stopped. Open Network settings to start it or switch to Direct.",
    })
  })

  test("testEgress is a no-op for Direct and refuses missing tunnel endpoints", async () => {
    expect(await service.testEgress()).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })

    state.setEgressSnapshot({ mode: "warp", phase: "failed", step: "start", error: "down" })
    expect(await service.testEgress()).toEqual({
      ok: false,
      state: expect.objectContaining({ mode: "warp", phase: "failed" }),
      error: "WARP is not running.",
    })

    state.setEgressSnapshot({ mode: "tor", phase: "failed", step: "start", error: "down" })
    expect(await service.testEgress()).toEqual({
      ok: false,
      state: expect.objectContaining({ mode: "tor", phase: "failed" }),
      error: "Tor is not running.",
    })
  })
})

describe("egress startup gate", () => {
  test("Direct passes immediately and ready/active tunnels pass without waiting", async () => {
    expect(await service.waitEgressReady(10, 10)).toEqual({ mode: "direct", phase: "off" })

    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.2" })
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "warp", phase: "ready" })
    state.setEgressSnapshot({ mode: "warp", phase: "active", exitIp: "203.0.113.2" })
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "warp", phase: "active" })
  })

  test("fails closed with the tunnel step and error when the tunnel failed", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "failed", step: "trace", error: "warp=off" })
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).message).toBe(
        "WARP is not ready: trace: warp=off. Open Network settings or switch to Direct.",
      )
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("trace")
    }
  })

  test("waits for a starting tunnel to become ready", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "tor", phase: "starting", step: "Starting Tor" })
    const waiting = service.waitEgressReady(2_000, 2_000)
    setTimeout(() => {
      state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.7" })
    }, 25)
    expect(await waiting).toMatchObject({ mode: "tor", phase: "ready", exitIp: "198.51.100.7" })
  })

  test("times out while starting and during rotation with actionable errors", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({
      mode: "tor",
      phase: "starting",
      step: "Starting Tor",
      error: "Waiting for Tor to become ready",
    })
    try {
      await service.waitEgressReady(30, 30)
      throw new Error("expected timeout")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as Error).message).toContain("timed out waiting for readiness")
    }

    state.setEgressSnapshot({ mode: "warp", phase: "rotating", step: "Rotating WARP" })
    try {
      await service.waitEgressReady(30, 30)
      throw new Error("expected timeout")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("Rotating WARP")
      expect((error as Error).message).toBe(
        "WARP is not ready: Rotating WARP. Open Network settings or switch to Direct.",
      )
    }
  })

  test("a rotating tunnel can finish within the rotation window", async () => {
    await service.applyEgressMode("direct")
    state.setEgressSnapshot({ mode: "warp", phase: "rotating", step: "Rotating WARP" })
    const waiting = service.waitEgressReady(20, 2_000)
    setTimeout(() => {
      state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.99" })
    }, 25)
    expect(await waiting).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.99" })
  })
})

describe("egress rotation", () => {
  test("Direct has no tunnel to rotate and consumes no cap", async () => {
    process.env.LARPCODE_EGRESS = "direct"
    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "direct",
      step: "mode",
      error: "Direct mode has no tunnel to rotate.",
      ip_before: null,
      ip_after: null,
      steps: [],
    })
    expect(fs.existsSync(rotationsFile())).toBe(false)
  })

  test("auto-rotation enforces the shared persisted hourly cap before touching the tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "2"
    writeFullRotationCap(2)
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rate-limit",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: ["rate_limit used=2 limit=2"],
    })
    expect(outcome.error).toContain("Rotation limit reached (2/2 in the last hour). Try again in ")
    expect(outcome.error).toMatch(/Try again in (59|60) min\.$/)
    expect(outcome.retryAfterMs).toBeGreaterThan(0)
    expect(outcome.retryAfterMs).toBeLessThanOrEqual(3_600_000)
    expect(state.getEgressSnapshot().lastRotation).toMatchObject({
      status: "failed",
      ipBefore: "203.0.113.5",
      ipAfter: null,
    })
    expect(state.getEgressSnapshot().phase).toBe("ready")
  })

  test("auto Tor rotation without a running tunnel fails honestly and records the cap use", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })
    const outcome = await service.rotateEgress()
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      error: "Tor is not running. Enable Tor before rotating its circuit.",
      ip_before: "198.51.100.8",
      ip_after: null,
    })
    expect(outcome.steps[0]).toBe("cap used=1/30")
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "not-running",
      lastRotation: { status: "failed", ipBefore: "198.51.100.8", ipAfter: null },
    })
  })

  test("manual rotation bypasses a full auto-rotate cap without consuming it", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "2"
    writeFullRotationCap(2)
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      error: "Tor is not running. Enable Tor before rotating its circuit.",
      ip_before: "198.51.100.8",
      ip_after: null,
      steps: [],
    })
    expect(rotation.rotationTimestamps()).toHaveLength(2)
  })

  test("WARP rotation honors a persisted registration backoff without consuming the hourly cap", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    const backoffFile = path.join(
      root,
      "opencode",
      "larpcode",
      "egress",
      service.egressOwner(),
      "warp",
      "registration-backoff.json",
    )
    fs.mkdirSync(path.dirname(backoffFile), { recursive: true })
    fs.writeFileSync(
      backoffFile,
      JSON.stringify({ at: Date.now(), until: Date.now() + 10 * 60_000, reason: "429" }),
      "utf8",
    )
    try {
      const outcome = await service.rotateEgress(undefined, { manual: true })
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "register",
        ip_before: "203.0.113.5",
        ip_after: null,
      })
      expect(outcome.retryAfterMs).toBeGreaterThan(0)
      expect(outcome.error).toContain("wgcf register is cooling down")
      expect(fs.existsSync(rotationsFile())).toBe(false)
      expect(state.getEgressSnapshot()).toMatchObject({
        mode: "warp",
        phase: "ready",
        exitIp: "203.0.113.5",
        lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
      })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
  })

  test("WARP rotation failure updates state and lastRotation without claiming success", async () => {
    const fakeWireproxy = path.join(root, "fake-wireproxy.exe")
    const fakeWgcf = path.join(root, "fake-wgcf.exe")
    fs.writeFileSync(fakeWireproxy, "not executable")
    fs.writeFileSync(fakeWgcf, "not executable")
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WIREPROXY_BIN = fakeWireproxy
    process.env.LARPCODE_WGCF_BIN = fakeWgcf
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome.status).toBe("failed")
    expect(outcome.mode).toBe("warp")
    expect(outcome.ip_before).toBe("203.0.113.5")
    expect(outcome.ip_after).toBeNull()
    expect(outcome.step).toBe("register")
    expect(outcome.error).toContain("wgcf register failed")
    expect(outcome.steps.some((step) => step.startsWith("cap used="))).toBe(false)
    expect(fs.existsSync(rotationsFile())).toBe(false)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "register",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
    })
  })
})

describe("egress watchdog", () => {
  const warpSnapshot = {
    mode: "warp" as const,
    phase: "ready" as const,
    exitIp: "203.0.113.5",
    warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
  }

  test("tolerates transient WARP trace failures, resets on success, and fails closed after consecutive failures", async () => {
    expect(service.WATCHDOG_FAILURE_THRESHOLD).toBe(3)
    state.setEgressSnapshot(warpSnapshot)
    let healthy = false
    state.setRawFetch((async () => {
      if (healthy) return new Response("ip=203.0.113.5\nwarp=on\n", { status: 200 })
      return new Response("error", { status: 502 })
    }) as unknown as typeof fetch)

    await service.watchdogTick()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")

    healthy = true
    await service.watchdogTick()
    healthy = false
    await service.watchdogTick()
    await service.watchdogTick()
    expect(state.getEgressSnapshot().phase).toBe("ready")

    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "watchdog",
      error: "WARP health check failed: trace returned HTTP 502",
      retryable: true,
    })
  })

  test("a healthy WARP probe refreshes a changed exit IP without flipping to active", async () => {
    state.setEgressSnapshot(warpSnapshot)
    state.setRawFetch((async () => new Response("ip=203.0.113.77\nwarp=on\n", { status: 200 })) as unknown as typeof fetch)
    await service.watchdogTick()
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.77",
      warp: { exitIp: "203.0.113.77" },
    })
    expect(state.getEgressSnapshot().verifiedAt).toBeNumber()
  })
})
