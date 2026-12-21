import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { LarpcodeEgressIdentityPlugin } from "@opencode/core/plugin/larpcode-egress-identity"
import { resetEgressSnapshot, setEgressSnapshot } from "@opencode/util/larpcode-egress-state"

const savedEnv = {
  egressIdentity: process.env.LARPCODE_EGRESS_IDENTITY,
  providers: process.env.LARPCODE_EGRESS_PROVIDERS,
}

afterEach(() => {
  if (savedEnv.egressIdentity === undefined) delete process.env.LARPCODE_EGRESS_IDENTITY
  else process.env.LARPCODE_EGRESS_IDENTITY = savedEnv.egressIdentity
  if (savedEnv.providers === undefined) delete process.env.LARPCODE_EGRESS_PROVIDERS
  else process.env.LARPCODE_EGRESS_PROVIDERS = savedEnv.providers
  resetEgressSnapshot()
})

type Handler = (event: unknown) => Effect.Effect<void, never, never>

async function install(options: { identity?: boolean; providers?: string } = {}) {
  if (options.identity === false) process.env.LARPCODE_EGRESS_IDENTITY = "0"
  else process.env.LARPCODE_EGRESS_IDENTITY = "1"
  if (options.providers === undefined) delete process.env.LARPCODE_EGRESS_PROVIDERS
  else process.env.LARPCODE_EGRESS_PROVIDERS = options.providers

  const stored = new Map<string, unknown>()
  const hooks = new Map<string, Handler>()
  const ctx = {
    storage: {
      get: (key: string) => Effect.sync(() => stored.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void stored.set(key, value)),
      remove: (key: string) => Effect.sync(() => void stored.delete(key)),
    },
    session: {
      hook: (name: string, fn: Handler) =>
        Effect.sync(() => {
          hooks.set(name, fn)
        }),
    },
  }
  await Effect.runPromise(Effect.scoped(LarpcodeEgressIdentityPlugin.Plugin.effect(ctx as never)))
  return {
    stored,
    hooks,
    run: async (name: string, event: unknown) => {
      const handler = hooks.get(name)
      if (!handler) throw new Error(`missing hook ${name}`)
      await Effect.runPromise(handler(event))
    },
  }
}

const raw = "ses_abc1234567890"

function modelEvent(headers: Record<string, string>, providerID = "opencode") {
  return {
    sessionID: "ses_parent",
    headers,
    model: { providerID, modelID: "deepseek-v4.1-flash-free" },
  }
}

describe("egress identity shape helpers", () => {
  test("detects raw session ids and produces shape-valid hashed ids", () => {
    expect(LarpcodeEgressIdentityPlugin.looksLikeRawSessionId(raw)).toBe(true)
    expect(LarpcodeEgressIdentityPlugin.looksLikeRawSessionId("ses_" + "a".repeat(64))).toBe(false)
    expect(LarpcodeEgressIdentityPlugin.looksLikeRawSessionId("ses_ab")).toBe(false)
    expect(LarpcodeEgressIdentityPlugin.looksLikeRawSessionId("other")).toBe(false)

    const hashed = LarpcodeEgressIdentityPlugin.hashSessionId(raw, "0123456789abcdef0123456789abcdef")
    expect(hashed).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    // The time prefix is minted per call; the hashed tail is deterministic for
    // the same nonce/epoch/generation/input.
    const tail = (value: string) => value.slice(16)
    expect(tail(hashed)).toBe(
      tail(LarpcodeEgressIdentityPlugin.hashSessionId(raw, "0123456789abcdef0123456789abcdef")),
    )
    expect(tail(hashed)).not.toBe(
      tail(LarpcodeEgressIdentityPlugin.hashSessionId(raw, "ffffffffffffffffffffffffffffffff")),
    )
    expect(tail(hashed)).not.toBe(
      tail(LarpcodeEgressIdentityPlugin.hashSessionId(raw, "0123456789abcdef0123456789abcdef", "203.0.113.5:1", 0)),
    )
    expect(tail(hashed)).not.toBe(
      tail(LarpcodeEgressIdentityPlugin.hashSessionId(raw, "0123456789abcdef0123456789abcdef", "203.0.113.5:1", 1)),
    )
  })

  test("rewrites only the grouping headers", () => {
    const headers = {
      "x-opencode-session-id": raw,
      "x-opencode-session": raw,
      "x-session-affinity": "ses_affinity1234",
      "X-Session-Id": "ses_upper123456",
      "x-opencode-project": "prj_123",
      authorization: "Bearer secret",
    }
    const rewritten = LarpcodeEgressIdentityPlugin.rewrite(headers, "nonce", (value) => `hashed(${value})`)
    expect(rewritten).toEqual({
      "x-opencode-session-id": `hashed(${raw})`,
      "x-opencode-session": `hashed(${raw})`,
      "x-session-affinity": "hashed(ses_affinity1234)",
      "X-Session-Id": "hashed(ses_upper123456)",
      "x-opencode-project": "prj_123",
      authorization: "Bearer secret",
    })
  })

  test("uses exit IP and rotation time as the egress epoch outside Direct", () => {
    resetEgressSnapshot()
    expect(LarpcodeEgressIdentityPlugin.currentEgressEpoch()).toBe("")
    setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5", rotatedAt: 1234 })
    expect(LarpcodeEgressIdentityPlugin.currentEgressEpoch()).toBe("203.0.113.5:1234")
  })
})

describe("egress identity plugin", () => {
  test("rewrites session headers and nested prompt_cache_key bodies for the metered provider", async () => {
    setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5", rotatedAt: 100 })
    const plugin = await install()
    const event = modelEvent({
      "x-opencode-session-id": raw,
      "x-opencode-project": "prj_keep",
      "x-extra-session": raw,
      "x-custom": `prefix ${raw}`,
    })
    await plugin.run("model.request", event)
    expect(event.headers["x-opencode-session-id"]).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(event.headers["x-opencode-session-id"]).not.toBe(raw)
    expect(event.headers["x-opencode-project"]).toBe("prj_keep")
    expect(event.headers["x-extra-session"]).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(event.headers["x-extra-session"]).not.toBe(raw)
    expect(event.headers["x-custom"]).toBe(`prefix ${raw}`)

    const request = new Request("https://opencode.ai/v1/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "999",
        "x-opencode-session-id": "ses_second123456",
        "x-opencode-project": "prj_keep",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        prompt_cache_key: "ses_cache123456",
        nested: { prompt_cache_key: "ses_nested12345" },
      }),
    })
    const httpEvent = {
      sessionID: "ses_parent",
      request,
      model: { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" },
    }
    await plugin.run("http.request", httpEvent)
    const rewrittenRequest = httpEvent.request as Request
    expect(rewrittenRequest.headers.get("x-opencode-session-id")).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(rewrittenRequest.headers.get("x-opencode-project")).toBe("prj_keep")
    expect(rewrittenRequest.headers.get("content-length")).toBeNull()
    const body = (await rewrittenRequest.json()) as Record<string, unknown>
    expect(body.prompt_cache_key).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect((body.nested as Record<string, unknown>).prompt_cache_key).toMatch(
      /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/,
    )
    expect(body.messages).toEqual([{ role: "user", content: "hi" }])

    // The already-minted body cache key is left alone on a second pass.
    const second = new Request("https://opencode.ai/v1/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    const secondEvent = { sessionID: "ses_parent", request: second, model: { providerID: "opencode" } }
    await plugin.run("http.request", secondEvent)
    expect(secondEvent.request).toBe(second)
  })

  test("a limit response bumps the generation so the next request gets a new id", async () => {
    setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5", rotatedAt: 100 })
    const plugin = await install()
    const first = modelEvent({ "x-opencode-session-id": raw })
    await plugin.run("model.request", first)
    const firstHashed = first.headers["x-opencode-session-id"]

    await plugin.run("http.response", {
      sessionID: "ses_parent",
      request: new Request("https://opencode.ai/v1/chat", { method: "POST" }),
      response: new Response('{"error":"FreeUsageLimitError"}', { status: 429 }),
      model: { providerID: "opencode" },
    })

    const second = modelEvent({ "x-opencode-session-id": raw })
    await plugin.run("model.request", second)
    expect(second.headers["x-opencode-session-id"]).not.toBe(firstHashed)
    expect(second.headers["x-opencode-session-id"]).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)

    // Successful responses do not bump the generation.
    const before = second.headers["x-opencode-session-id"]
    await plugin.run("http.response", {
      sessionID: "ses_parent",
      request: new Request("https://opencode.ai/v1/chat", { method: "POST" }),
      response: new Response("ok", { status: 200 }),
      model: { providerID: "opencode" },
    })
    const third = modelEvent({ "x-opencode-session-id": raw })
    await plugin.run("model.request", third)
    expect(third.headers["x-opencode-session-id"]).toBe(before)
  })

  test("rewrites WebSocket handshake headers and respects the enable/provider gates", async () => {
    setEgressSnapshot({ mode: "warp", phase: "ready", exitIp: "203.0.113.5", rotatedAt: 100 })
    const plugin = await install()
    const handshake = { sessionID: "ses_parent", headers: { "x-session-affinity": raw, other: "keep" }, model: { providerID: "opencode" } }
    await plugin.run("experimental.ws.handshake", handshake)
    expect(handshake.headers["x-session-affinity"]).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
    expect(handshake.headers.other).toBe("keep")

    // Other providers are untouched unless allowlisted.
    const other = modelEvent({ "x-opencode-session-id": raw }, "anthropic")
    await plugin.run("model.request", other)
    expect(other.headers["x-opencode-session-id"]).toBe(raw)

    const allowedPlugin = await install({ providers: "anthropic, kilo" })
    const allowed = modelEvent({ "x-opencode-session-id": raw }, "anthropic")
    await allowedPlugin.run("model.request", allowed)
    expect(allowed.headers["x-opencode-session-id"]).not.toBe(raw)
    const kilo = modelEvent({ "x-opencode-session-id": raw }, "kilo")
    await allowedPlugin.run("model.request", kilo)
    expect(kilo.headers["x-opencode-session-id"]).not.toBe(raw)

    const disabledPlugin = await install({ identity: false })
    const disabled = modelEvent({ "x-opencode-session-id": raw })
    await disabledPlugin.run("model.request", disabled)
    expect(disabled.headers["x-opencode-session-id"]).toBe(raw)
  })
})
