import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-rotate-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
  "LARPCODE_RESUME_AFTER_ROTATION",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const plugin = await import("@opencode/core/plugin/larpcode-auto-rotate")
const service = await import("@opencode/core/larpcode-egress-service")
const state = await import("@opencode/util/larpcode-egress-state")
const rotation = await import("@opencode/util/larpcode-rotation-limit")
const history = await import("@opencode/util/larpcode-egress-history")

type Handler = (event: unknown) => Effect.Effect<void, never, never>
const handlers = new Map<string, Handler>()

const fakeContext = {
  session: {
    hook: (name: string, fn: Handler) => {
      handlers.set(name, fn)
      return Effect.void
    },
    create: (input: { readonly id?: string }) => Effect.succeed({ id: input?.id ?? "ses_probe_generated" }),
    prompt: () => Effect.succeed({}),
    context: () =>
      Effect.succeed([{ type: "assistant", content: [{ type: "text", text: "pong" }] }]),
    remove: () => Effect.succeed(undefined),
  },
}

const handler = () => handlers.get("http.response")

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(async () => {
  handlers.clear()
  plugin._resetAutoRotateForTests()
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.XDG_DATA_HOME = root
  rotation.resetRotationLimit()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  service._resetEgressServiceForTests()
  await Effect.runPromise(Effect.scoped(plugin.Plugin.effect(fakeContext as never)))
  expect(handler()).toBeDefined()
})

afterEach(async () => {
  plugin._resetAutoRotateForTests()
  await service.shutdownEgressService()
  service._resetEgressServiceForTests()
  history.resetEgressHistory()
  state.resetEgressSnapshot()
  rotation.resetRotationLimit()
})

function rotationsFile(): string {
  return path.join(root, "opencode", "larpcode", "egress", "rotations.json")
}

function writeFullCap() {
  fs.mkdirSync(path.dirname(rotationsFile()), { recursive: true })
  fs.writeFileSync(rotationsFile(), JSON.stringify({ timestamps: [Date.now()] }), "utf8")
}

function responseEvent(url: string, status: number, body: string, sessionID = "ses_chat") {
  return {
    sessionID,
    request: new Request(url, { method: "POST" }),
    response: new Response(body, { status }),
  }
}

async function runResponse(url: string, status: number, body: string, sessionID = "ses_chat") {
  await Effect.runPromise(handler()!(responseEvent(url, status, body, sessionID)))
}

async function waitForLastRotation() {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    if (state.getEgressSnapshot().lastRotation) return state.getEgressSnapshot().lastRotation
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for rotation attempt")
}

describe("LarpCode auto-rotate plugin", () => {
  test("registers the response hook", async () => {
    expect(handler()).toBeDefined()
  })

  test.each([
    ["429", 429],
    ["403", 403],
  ])("fires a rotation on opencode.ai FreeUsageLimitError with status %s", async (_, status) => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()

    await runResponse("https://opencode.ai/v1/messages", status, '{"error":"FreeUsageLimitError"}')
    const lastRotation = await waitForLastRotation()
    expect(lastRotation).toMatchObject({ status: "failed", ipBefore: "203.0.113.5", ipAfter: null })
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    expect(history.isBurnedIp("203.0.113.5")).toBe(true)
    // Let the in-flight rotation promise settle before the next case resets state.
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  test.each([
    ["non-opencode host", "https://api.kilo.ai/v1", 429, "FreeUsageLimitError"],
    ["lookalike host", "https://notopencode.ai/v1", 429, "FreeUsageLimitError"],
    ["suffix lookalike host", "https://opencode.ai.example.com/v1", 429, "FreeUsageLimitError"],
    ["400 status", "https://opencode.ai/v1", 400, "FreeUsageLimitError"],
    ["500 status", "https://opencode.ai/v1", 500, "FreeUsageLimitError"],
    ["429 without quota body", "https://opencode.ai/v1", 429, "too many requests"],
    ["403 without quota body", "https://opencode.ai/v1", 403, "Workspace access denied"],
    ["BudgetLimitError", "https://opencode.ai/v1", 403, '{"error":"BudgetLimitError"}'],
    ["GoUsageLimitError", "https://opencode.ai/v1", 429, '{"error":"GoUsageLimitError"}'],
    ["usage limit text", "https://opencode.ai/v1", 429, "You have reached your usage limit"],
    ["limit reached text", "https://opencode.ai/v1", 403, "Daily limit reached for this account"],
    ["rate limit text", "https://opencode.ai/v1", 429, "rate limit exceeded"],
    ["lowercase free usage limit text", "https://opencode.ai/v1", 429, "free usage limit reached"],
  ])("does not rotate on %s", async (_, url, status, body) => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()

    await runResponse(url, status, body)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(state.getEgressSnapshot().lastRotation).toBeUndefined()
    expect(rotation.rotationTimestamps()).toHaveLength(1)
    expect(history.isBurnedIp("203.0.113.5")).toBe(false)
  })

  test.each([
    ["auto-rotate disabled", "warp", "false"],
    ["Direct mode", "direct", "true"],
  ])("does not rotate on %s", async (_, egress, autoRotate) => {
    process.env.LARPCODE_EGRESS = egress
    process.env.LARPCODE_AUTO_ROTATE = autoRotate
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()

    await runResponse("https://opencode.ai/v1", 429, "FreeUsageLimitError")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(state.getEgressSnapshot().lastRotation).toBeUndefined()
    expect(rotation.rotationTimestamps()).toHaveLength(1)
  })

  test("ignores probe sessions by id prefix", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()

    await runResponse("https://opencode.ai/v1", 429, "FreeUsageLimitError", "ses_probe_abcdef")
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(state.getEgressSnapshot().lastRotation).toBeUndefined()
    expect(history.isBurnedIp("203.0.113.5")).toBe(false)
  })

  test("ignores malformed URLs without throwing", async () => {
    process.env.LARPCODE_EGRESS = "warp"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "1"
    state.setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5" })
    writeFullCap()
    await Effect.runPromise(
      handler()!({
        request: { url: "not a url" },
        response: new Response("FreeUsageLimitError", { status: 429 }),
      }),
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(state.getEgressSnapshot().lastRotation).toBeUndefined()
  })
})

describe("auto-rotate decision helpers", () => {
  test("decideRotation spaces rotations, waits while locked, and pauses a long streak", () => {
    const base = { now: 10_000, last: 0, streak: 0, locked: false, pending: true }
    expect(plugin.decideRotation(base)).toEqual({ run: true })
    expect(plugin.decideRotation({ ...base, locked: true })).toEqual({ run: false, retryMs: 2_000 })
    expect(plugin.decideRotation({ ...base, locked: true, pending: false })).toEqual({ run: false })
    expect(plugin.decideRotation({ ...base, last: 9_000, now: 10_000 })).toEqual({
      run: false,
      retryMs: 2_000,
    })
    expect(plugin.decideRotation({ ...base, last: 9_000, now: 10_000, pending: false })).toEqual({
      run: false,
    })
    expect(plugin.decideRotation({ ...base, streak: 10 })).toEqual({
      run: false,
      pause: true,
      retryMs: 180_000,
    })
    expect(plugin.decideRotation({ ...base, streak: 10, pending: false })).toEqual({
      run: false,
      pause: true,
    })
  })

  test("shouldRetryRotation retries only while chats wait, unless superseded, stopped, or out of retries", () => {
    expect(plugin.shouldRetryRotation({}, true, 0)).toBe(true)
    expect(plugin.shouldRetryRotation(undefined, true, 0)).toBe(true)
    expect(plugin.shouldRetryRotation(null, true, 2)).toBe(true)
    expect(plugin.shouldRetryRotation({}, false, 0)).toBe(false)
    expect(plugin.shouldRetryRotation({ superseded: true }, true, 0)).toBe(false)
    expect(plugin.shouldRetryRotation({ stopped: true }, true, 0)).toBe(false)
    expect(plugin.shouldRetryRotation({}, true, 3)).toBe(false)
  })

  test("routeIsSpent only spends hand-picked routes under Auto", () => {
    expect(plugin.limitStreakMax(true)).toBe(2)
    expect(plugin.limitStreakMax(false)).toBe(5)
    expect(plugin.routeIsSpent(0, 0, true)).toBe(false)
    expect(plugin.routeIsSpent(1, 1, true)).toBe(false)
    expect(plugin.routeIsSpent(2, 0, true)).toBe(true)
    expect(plugin.routeIsSpent(0, 2, true)).toBe(true)
    expect(plugin.routeIsSpent(0, 5, false)).toBe(false)
    expect(plugin.routeIsSpent(9, 9, false)).toBe(false)
  })

  test("classifyProbeError separates limit, transport retry, and other failures", () => {
    expect(plugin.classifyProbeError({ type: "provider.free-limit" })).toBe("limit")
    expect(plugin.classifyProbeError({ message: "Free Usage Limit reached" })).toBe("limit")
    expect(plugin.classifyProbeError({ message: "rate limit" })).toBe("limit")
    expect(plugin.classifyProbeError({ message: "Too Many Requests" })).toBe("limit")
    expect(plugin.classifyProbeError({ type: "provider.transport" })).toBe("retry")
    expect(plugin.classifyProbeError({ message: "read ECONNRESET" })).toBe("retry")
    expect(plugin.classifyProbeError({ message: "connect ECONNREFUSED" })).toBe("retry")
    expect(plugin.classifyProbeError({ message: "network error" })).toBe("retry")
    expect(plugin.classifyProbeError({ type: "provider.auth", message: "bad key" })).toBe("failed")
    expect(plugin.classifyProbeError({})).toBe("failed")
  })
})
