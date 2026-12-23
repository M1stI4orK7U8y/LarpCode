import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-egress-service-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_EGRESS_OWNER",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_USQUE_BIN",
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

  test("Direct testEgress never touches tunnel stop or setup operations", async () => {
    let calls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        calls += 1
        throw new Error("must not stop WARP")
      },
      stopTor: async () => {
        calls += 1
        throw new Error("must not stop Tor")
      },
      setupWarp: async () => {
        calls += 1
        throw new Error("must not start WARP")
      },
      setupTor: async () => {
        calls += 1
        throw new Error("must not start Tor")
      },
    })

    expect(await service.testEgress()).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
    expect(calls).toBe(0)
  })

  test("switching to Direct isolates a WARP stop failure, still stops Tor, and never starts a tunnel", async () => {
    let torStops = 0
    let setupCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        throw new Error("warp stop boom")
      },
      stopTor: async () => {
        torStops += 1
      },
      setupWarp: async () => {
        setupCalls += 1
        throw new Error("must not start WARP")
      },
      setupTor: async () => {
        setupCalls += 1
        throw new Error("must not start Tor")
      },
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.2",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const result = await service.applyEgressMode("direct")
    expect(result).toMatchObject({
      ok: false,
      error: "stop: WARP stop failed: warp stop boom",
      state: {
        mode: "direct",
        phase: "failed",
        step: "stop",
        error: "WARP stop failed: warp stop boom",
        retryable: true,
      },
    })
    expect(torStops).toBe(1)
    expect(setupCalls).toBe(0)
    // Direct requests still pass the startup gate instead of hanging on "starting".
    expect(await service.waitEgressReady(10, 10)).toMatchObject({ mode: "direct", phase: "failed" })
  })

  test("WARP startup throw fails closed instead of leaving starting or falling back to Tor", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let torSetupCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupWarp: async () => {
        throw new Error("warp setup boom")
      },
      setupTor: async () => {
        torSetupCalls += 1
        throw new Error("must not start Tor")
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      error: "startup: warp setup boom",
      state: {
        mode: "warp",
        phase: "failed",
        step: "startup",
        error: "warp setup boom",
        retryable: true,
      },
    })
    expect(torSetupCalls).toBe(0)
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as Error).message).toContain("warp setup boom")
    }
  })

  test("Tor startup throw fails closed instead of leaving starting", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupTor: async () => {
        throw new Error("tor setup boom")
      },
    })

    const result = await service.applyEgressMode("tor")
    expect(result).toMatchObject({
      ok: false,
      error: "startup: tor setup boom",
      state: {
        mode: "tor",
        phase: "failed",
        step: "startup",
        error: "tor setup boom",
        retryable: true,
      },
    })
  })

  test("testEgress settles an unexpected probe throw as failed state", async () => {
    service._resetEgressServiceForTests({
      waitForWarpTrace: async () => {
        throw new Error("trace boom")
      },
      stopWarp: async () => {},
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const result = await service.testEgress()
    expect(result).toMatchObject({
      ok: false,
      error: "trace boom",
      state: {
        mode: "warp",
        phase: "failed",
        step: "test",
        error: "trace boom",
        retryable: true,
      },
    })
  })
})

describe("Direct preemption of WARP startup and rotation", () => {
  beforeEach(() => {
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
  })

  const tunnel = {
    dir: root,
    configPath: path.join(root, "wireproxy.conf"),
    pidFile: path.join(root, "wireproxy.pid"),
    logPath: path.join(root, "wireproxy.log"),
    httpPort: 41001,
    socksPort: 41002,
    healthPort: 41003,
    username: "u:p",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:41001",
    socksUrl: "socks5://u:p@127.0.0.1:41002",
    exitIp: "203.0.113.9",
  }

  test("switching to Direct cancels a hung WARP startup instead of waiting for it", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let releaseSetup!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const setupGate = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      releaseSetup = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let captured: any
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      setupWarp: (async (options: any) => {
        captured = options
        markStarted()
        return await setupGate
      }) as never,
    })

    try {
      const starting = service.applyEgressMode("warp")
      await started
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      expect(captured).toMatchObject({ maxEndpointAttempts: 2 })
      expect(captured?.cancelled?.()).toBe(false)

      const began = Date.now()
      const direct = await service.applyEgressMode("direct")
      expect(Date.now() - began).toBeLessThan(1_000)
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
      expect(captured?.cancelled?.()).toBe(true)

      // The startup promise resolves promptly even though setupWarp is still hung.
      const startedResult = await starting
      expect(startedResult.ok).toBe(false)
      expect(startedResult.error).toContain("cancelled")

      releaseSetup({ ok: true, tunnel })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(stopWarpCalls).toBeGreaterThanOrEqual(2)
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
    } finally {
      releaseSetup({ ok: true, tunnel })
    }
  })

  test("switching to Direct cancels a hung WARP rotation and keeps Direct active", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })
    let releaseRotate!: (outcome: any) => void
    const rotateGate = new Promise<any>((resolve) => {
      releaseRotate = resolve
    })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    let captured: any
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      rotateWarp: (async (options: any) => {
        captured = options
        markStarted()
        return await rotateGate
      }) as never,
    })

    try {
      const rotating = service.rotateEgress(undefined, { manual: true })
      await started
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "rotating" })
      expect(captured).toMatchObject({ maxEndpointAttempts: 2, ipBefore: "203.0.113.5" })
      expect(captured?.cancelled?.()).toBe(false)

      const began = Date.now()
      const direct = await service.applyEgressMode("direct")
      expect(Date.now() - began).toBeLessThan(1_000)
      expect(direct).toEqual({ ok: true, state: { mode: "direct", phase: "off" } })
      expect(captured?.cancelled?.()).toBe(true)

      const outcome = await rotating
      expect(outcome).toMatchObject({
        status: "failed",
        mode: "warp",
        step: "cancelled",
        ip_before: "203.0.113.5",
        ip_after: null,
      })

      releaseRotate({
        status: "rotated",
        ip_before: "203.0.113.5",
        ip_after: "203.0.113.9",
        steps: [],
        tunnel,
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(stopWarpCalls).toBeGreaterThanOrEqual(2)
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "direct", phase: "off" })
    } finally {
      releaseRotate({ status: "failed", step: "setup", error: "released", steps: [] })
    }
  })

  test("a late cancelled WARP startup cannot stop or overwrite a newer WARP tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let resolveFirst!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const first = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      resolveFirst = resolve
    })
    let resolveSecond!: (result: { ok: true; tunnel: typeof tunnel }) => void
    const second = new Promise<{ ok: true; tunnel: typeof tunnel }>((resolve) => {
      resolveSecond = resolve
    })
    let setupCalls = 0
    let secondStarted!: () => void
    const startedSecond = new Promise<void>((resolve) => {
      secondStarted = resolve
    })
    let stopWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {
        stopWarpCalls += 1
      },
      stopTor: async () => {},
      setupWarp: (async () => {
        setupCalls += 1
        if (setupCalls === 1) return await first
        secondStarted()
        return await second
      }) as never,
    })

    try {
      const firstStart = service.applyEgressMode("warp")
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(setupCalls).toBe(1)

      await service.applyEgressMode("direct")
      expect(await firstStart).toMatchObject({ ok: false })

      const secondStart = service.applyEgressMode("warp")
      await startedSecond
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })

      // The old startup finally resolves after a new WARP startup has begun.
      resolveFirst({ ok: true, tunnel })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "starting" })
      // Only the three stopActive calls ran; the old startup's late cleanup was skipped.
      expect(stopWarpCalls).toBe(3)

      const freshTunnel = { ...tunnel, exitIp: "203.0.113.10" }
      resolveSecond({ ok: true, tunnel: freshTunnel })
      const applied = await secondStart
      expect(applied).toMatchObject({ ok: true, state: { mode: "warp", phase: "ready", exitIp: "203.0.113.10" } })
      expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.10" })
    } finally {
      resolveFirst({ ok: true, tunnel })
      resolveSecond({ ok: true, tunnel })
    }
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

  test("prefers the live tunnel over a stale settings mode when rotating", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "tor", phase: "ready", exitIp: "198.51.100.8" })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "not-running",
      ip_before: "198.51.100.8",
    })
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
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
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
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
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

  test("WARP rotation throw settles as a failed rotation and never stays rotating or switches to Tor", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    let torSetupCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        throw new Error("warp rotate boom")
      },
      setupTor: async () => {
        torSetupCalls += 1
        throw new Error("must not start Tor")
      },
    })
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: "203.0.113.5",
      warp: { httpUrl: "http://u:p@127.0.0.1:41001", socksUrl: "socks5://u:p@127.0.0.1:41002" },
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "rotate",
      error: "warp rotate boom",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: [],
    })
    expect(torSetupCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "rotate",
      error: "warp rotate boom",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "203.0.113.5", ipAfter: null },
    })
    try {
      await service.waitEgressReady(10, 10)
      throw new Error("expected EgressNotReadyError")
    } catch (error) {
      expect(error).toBeInstanceOf(state.EgressNotReadyError)
      expect((error as InstanceType<typeof state.EgressNotReadyError>).step).toBe("rotate")
    }
  })

  test("Tor rotation throw settles as a failed rotation instead of staying rotating", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    const tunnel = {
      dir: root,
      torrcPath: path.join(root, "torrc"),
      pidFile: path.join(root, "tor.pid"),
      logPath: path.join(root, "tor.log"),
      cookiePath: path.join(root, "control_auth_cookie"),
      socksPort: 42001,
      controlPort: 42002,
      httpPort: 42003,
      socksUrl: "socks5://127.0.0.1:42001",
      httpUrl: "http://127.0.0.1:42003",
      exitIp: "198.51.100.8",
    }
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopTor: async () => {},
      setupTor: async () => ({ ok: true, tunnel }),
      rotateTor: async () => {
        throw new Error("tor rotate boom")
      },
    })
    expect(await service.applyEgressMode("tor")).toMatchObject({
      ok: true,
      state: { mode: "tor", phase: "ready", exitIp: "198.51.100.8" },
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "rotate",
      error: "tor rotate boom",
      ip_before: "198.51.100.8",
      ip_after: null,
      steps: [],
    })
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "tor",
      phase: "failed",
      step: "rotate",
      error: "tor rotate boom",
      retryable: true,
      lastRotation: { status: "failed", ipBefore: "198.51.100.8", ipAfter: null },
    })
  })

  test("an explicit rotation mode that disagrees with the live tunnel is refused without touching it", async () => {
    process.env.LARPCODE_EGRESS = "tor"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate WARP")
      },
      rotateTor: async () => {
        rotateCalls += 1
        throw new Error("must not rotate Tor")
      },
    })
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })

    const outcome = await service.rotateEgress("tor")
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "tor",
      step: "mode-mismatch",
      ip_before: "203.0.113.5",
      ip_after: null,
      steps: [],
    })
    expect(outcome.error).toContain("active egress mode is WARP")
    expect(rotateCalls).toBe(0)
    expect(state.getEgressSnapshot()).toMatchObject({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })

  test("explicit rotation after switching to Direct is refused without starting a tunnel", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let rotateCalls = 0
    service._resetEgressServiceForTests({
      rotateWarp: async () => {
        rotateCalls += 1
        throw new Error("must not rotate WARP")
      },
    })
    state.setEgressSnapshot({ mode: "direct", phase: "off" })

    const outcome = await service.rotateEgress("warp")
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "mode-mismatch",
      ip_before: null,
      ip_after: null,
      steps: [],
    })
    expect(outcome.error).toContain("active egress mode is Direct")
    expect(rotateCalls).toBe(0)
    expect(state.getEgressSnapshot()).toEqual({ mode: "direct", phase: "off" })
    expect(rotation.rotationTimestamps()).toHaveLength(0)
  })
})

describe("WARP protocol selection (MASQUE default)", () => {
  const masqueTunnel = {
    dir: root,
    configPath: path.join(root, "usque-config.json"),
    pidFile: path.join(root, "usque.pid"),
    logPath: path.join(root, "usque.log"),
    httpPort: 43001,
    username: "u",
    password: "p",
    httpUrl: "http://u:p@127.0.0.1:43001",
    exitIp: "2a09:bac5:50a:36e6::578:6",
  }

  test("defaults to MASQUE setup and appends the WireGuard switch hint to identity failures", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let setupWarpCalls = 0
    let setupMasqueCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupWarp: async () => {
        setupWarpCalls += 1
        throw new Error("must not use WireGuard")
      },
      setupMasque: async () => {
        setupMasqueCalls += 1
        return { ok: false as const, step: "burned", error: "WARP returned an already burned IPv6 /64 prefix." }
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(setupWarpCalls).toBe(0)
    expect(setupMasqueCalls).toBe(1)
    expect(result).toMatchObject({
      ok: false,
      state: {
        mode: "warp",
        phase: "failed",
        step: "burned",
        error:
          "WARP returned an already burned IPv6 /64 prefix. Try switching the WARP protocol to WireGuard in Network settings.",
        retryable: true,
      },
    })
    expect(result.error).toContain("Try switching the WARP protocol to WireGuard in Network settings.")
  })

  test("does not append the protocol switch hint to unrelated startup failures", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupMasque: async () => ({ ok: false as const, step: "start", error: "usque proxy exited" }),
    })

    const result = await service.applyEgressMode("warp")
    expect(result).toMatchObject({
      ok: false,
      state: { mode: "warp", phase: "failed", step: "start", error: "usque proxy exited" },
    })
  })

  test("uses WireGuard setup when LARPCODE_WARP_PROTOCOL=wireguard", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    const wireTunnel = {
      ...masqueTunnel,
      configPath: path.join(root, "wireproxy.conf"),
      pidFile: path.join(root, "wireproxy.pid"),
      logPath: path.join(root, "wireproxy.log"),
      socksPort: 43002,
      socksUrl: "socks5://u:p@127.0.0.1:43002",
      exitIp: "203.0.113.10",
    }
    let setupMasqueCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupWarp: async () => ({ ok: true as const, tunnel: wireTunnel }),
      setupMasque: async () => {
        setupMasqueCalls += 1
        throw new Error("must not use MASQUE")
      },
    })

    const result = await service.applyEgressMode("warp")
    expect(setupMasqueCalls).toBe(0)
    expect(result).toMatchObject({
      ok: true,
      state: { mode: "warp", phase: "ready", exitIp: "203.0.113.10" },
    })
  })

  test("rotation keeps using the live tunnel protocol even if settings change", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    let rotateMasqueCalls = 0
    let rotateWarpCalls = 0
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      setupMasque: async () => ({ ok: true as const, tunnel: masqueTunnel }),
      rotateMasque: async () => {
        rotateMasqueCalls += 1
        const exitIp = "2a09:bac5:50b:36e6::578:7"
        return {
          status: "rotated" as const,
          ip_before: masqueTunnel.exitIp,
          ip_after: exitIp,
          steps: [],
          tunnel: { ...masqueTunnel, exitIp },
        }
      },
      rotateWarp: async () => {
        rotateWarpCalls += 1
        throw new Error("must not rotate WireGuard")
      },
    })

    expect(await service.applyEgressMode("warp")).toMatchObject({
      ok: true,
      state: { phase: "ready", exitIp: masqueTunnel.exitIp },
    })
    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"

    const outcome = await service.rotateEgress(undefined, { manual: true })
    expect(rotateMasqueCalls).toBe(1)
    expect(rotateWarpCalls).toBe(0)
    expect(outcome).toMatchObject({
      status: "rotated",
      mode: "warp",
      ip_before: masqueTunnel.exitIp,
      ip_after: "2a09:bac5:50b:36e6::578:7",
    })
  })

  test("MASQUE rotation failures on identity limits include the protocol switch hint", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({
      mode: "warp",
      phase: "ready",
      exitIp: masqueTunnel.exitIp,
      warp: { httpUrl: masqueTunnel.httpUrl, exitIp: masqueTunnel.exitIp },
    })
    service._resetEgressServiceForTests({
      stopWarp: async () => {},
      stopMasque: async () => {},
      rotateMasque: async () => ({
        status: "failed" as const,
        step: "same-ip",
        error: "WARP returned the same egress IPv6 /64 prefix as before rotation.",
        ip_before: masqueTunnel.exitIp,
        steps: [],
      }),
    })

    const outcome = await service.rotateEgress(undefined, { manual: true })
    const expected =
      "WARP returned the same egress IPv6 /64 prefix as before rotation. Try switching the WARP protocol to WireGuard in Network settings."
    expect(outcome).toMatchObject({
      status: "failed",
      mode: "warp",
      step: "same-ip",
      ip_before: masqueTunnel.exitIp,
      ip_after: null,
    })
    expect(outcome.error).toBe(expected)
    expect(state.getEgressSnapshot()).toMatchObject({
      mode: "warp",
      phase: "failed",
      step: "same-ip",
      error: expected,
    })
  })

  test("MASQUE registration backoff names usque and suggests switching to WireGuard", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp })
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
        ip_before: masqueTunnel.exitIp,
        ip_after: null,
      })
      expect(outcome.error).toContain("usque register is cooling down")
      expect(outcome.error).toContain("switch the WARP protocol to WireGuard in Network settings")
      expect(outcome.retryAfterMs).toBeGreaterThan(0)
      expect(state.getEgressSnapshot()).toMatchObject({
        mode: "warp",
        phase: "ready",
        exitIp: masqueTunnel.exitIp,
      })
    } finally {
      fs.rmSync(path.join(root, "opencode", "larpcode", "egress", service.egressOwner()), {
        recursive: true,
        force: true,
      })
    }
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
