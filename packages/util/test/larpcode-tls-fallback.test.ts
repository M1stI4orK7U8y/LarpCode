import { describe, expect, test } from "bun:test"
import { CLASSICAL_GROUPS, tlsFallbackFetch } from "../src/larpcode-tls-fallback.js"

type Call = {
  input: Request | string | URL
  init: (RequestInit & { tls?: { ecdhCurve?: string }; proxy?: string | false }) | undefined
}

function urlOf(input: Request | string | URL) {
  return input instanceof Request ? input.url : String(input)
}

function methodOf(input: Request | string | URL, init?: RequestInit) {
  return init?.method ?? (input instanceof Request ? input.method : "GET")
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("classical TLS fallback fetch", () => {
  test("passes through non-https requests and requests with an explicit ecdhCurve", async () => {
    const calls: Call[] = []
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({ input, init })
      return new Response("ok")
    }) as unknown as typeof fetch
    const wrapped = tlsFallbackFetch({ fetch: base, stall: 5, probe: 5 })

    await wrapped("http://example.com/")
    await wrapped("https://example.com/", { tls: { ecdhCurve: "X25519" } } as RequestInit)
    expect(calls).toHaveLength(2)
    expect(calls[0]?.init).toBeUndefined()
    expect((calls[1]?.init as { tls?: { ecdhCurve?: string } }).tls?.ecdhCurve).toBe("X25519")
  })

  test("stalled standard handshake falls back to the classical curve and remembers the host", async () => {
    const calls: Call[] = []
    const fallbacks: string[] = []
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      const method = methodOf(input, init)
      const tls = (init as { tls?: { ecdhCurve?: string }; proxy?: string | false } | undefined)?.tls
      calls.push({ input, init: init as Call["init"] })
      if (method === "HEAD") {
        if (tls?.ecdhCurve === CLASSICAL_GROUPS) return new Response(null, { status: 204 })
        throw new Error("standard probe failed")
      }
      if (tls?.ecdhCurve === CLASSICAL_GROUPS) return new Response("classical", { status: 200 })
      // Standard request hangs until the wrapper aborts it.
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })
    }) as unknown as typeof fetch

    const wrapped = tlsFallbackFetch({
      fetch: base,
      stall: 15,
      probe: 100,
      onFallback: (origin) => fallbacks.push(origin),
    })

    const response = await wrapped("https://blocked.example/path", {
      method: "POST",
      proxy: "http://127.0.0.1:41001",
      tls: { ca: ["ca-pem"] },
      body: "payload",
    } as RequestInit)
    expect(await response.text()).toBe("classical")
    expect(fallbacks).toEqual(["https://blocked.example"])

    const probes = calls.filter((call) => methodOf(call.input, call.init) === "HEAD")
    expect(probes).toHaveLength(2)
    for (const probe of probes) {
      expect(urlOf(probe.input)).toBe("https://blocked.example")
      expect(probe.init).toMatchObject({
        redirect: "manual",
        keepalive: false,
        proxy: "http://127.0.0.1:41001",
      })
      expect(probe.init?.tls).toMatchObject({ ca: ["ca-pem"] })
    }
    expect(probes.map((probe) => probe.init?.tls?.ecdhCurve)).toEqual([undefined, CLASSICAL_GROUPS])

    const replay = calls.filter((call) => methodOf(call.input, call.init) === "POST").at(-1)
    expect(replay?.init).toMatchObject({
      method: "POST",
      proxy: "http://127.0.0.1:41001",
      tls: { ca: ["ca-pem"], ecdhCurve: CLASSICAL_GROUPS },
      body: "payload",
    })

    // Later requests to the same origin skip the standard attempt.
    const before = calls.length
    const second = await wrapped("https://blocked.example/other", { method: "GET" } as RequestInit)
    expect(await second.text()).toBe("classical")
    const secondCall = calls.slice(before)
    expect(secondCall).toHaveLength(1)
    expect(secondCall[0]?.init?.tls?.ecdhCurve).toBe(CLASSICAL_GROUPS)
    expect(fallbacks).toEqual(["https://blocked.example"])
  })

  test("connection errors fall back when the classical handshake succeeds", async () => {
    const calls: Call[] = []
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      const method = methodOf(input, init)
      const tls = (init as { tls?: { ecdhCurve?: string } } | undefined)?.tls
      calls.push({ input, init: init as Call["init"] })
      if (method === "HEAD") {
        if (tls?.ecdhCurve === CLASSICAL_GROUPS) return new Response(null, { status: 200 })
        throw new Error("probe failed")
      }
      if (tls?.ecdhCurve === CLASSICAL_GROUPS) return new Response("ok")
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
    }) as unknown as typeof fetch
    const wrapped = tlsFallbackFetch({ fetch: base, stall: 100, probe: 100 })
    const response = await wrapped("https://reset.example/")
    expect(await response.text()).toBe("ok")
    expect(calls.filter((call) => methodOf(call.input, call.init) === "POST" || methodOf(call.input, call.init) === "GET")).toHaveLength(2)
  })

  test("keeps the original error when neither handshake succeeds and does not cache a failure", async () => {
    const calls: Call[] = []
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({ input, init: init as Call["init"] })
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
    }) as unknown as typeof fetch
    const wrapped = tlsFallbackFetch({ fetch: base, stall: 100, probe: 100 })
    await expect(wrapped("https://down.example/")).rejects.toThrow("reset")
    // original + two probes; the next request checks again rather than remembering a failure
    expect(calls).toHaveLength(3)
    await expect(wrapped("https://down.example/again")).rejects.toThrow("reset")
    expect(calls.length).toBeGreaterThan(3)
  })

  test("does not replay streamed bodies, and does not fall back on unrelated errors", async () => {
    const calls: Call[] = []
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      calls.push({ input, init: init as Call["init"] })
      if (methodOf(input, init) === "HEAD") {
        const tls = (init as { tls?: { ecdhCurve?: string } } | undefined)?.tls
        return new Response(null, { status: tls?.ecdhCurve ? 200 : 500 })
      }
      throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
    }) as unknown as typeof fetch
    const wrapped = tlsFallbackFetch({ fetch: base, stall: 100, probe: 100 })
    const stream = new ReadableStream({ start(controller) { controller.close() } })
    await expect(wrapped("https://stream.example/", { method: "POST", body: stream as unknown as BodyInit })).rejects.toThrow(
      "reset",
    )

    const before = calls.length
    const unrelated = tlsFallbackFetch({
      fetch: (async () => {
        throw Object.assign(new Error("invalid"), { code: "ERR_INVALID_ARG" })
      }) as unknown as typeof fetch,
      stall: 100,
      probe: 100,
    })
    await expect(unrelated("https://other.example/")).rejects.toThrow("invalid")
    expect(calls.length).toBe(before)
  })

  test("rechecks a host after the retry window while staying on the classical handshake", async () => {
    let standardWorks = false
    const base = (async (input: Request | string | URL, init?: RequestInit) => {
      const method = methodOf(input, init)
      const tls = (init as { tls?: { ecdhCurve?: string } } | undefined)?.tls
      if (method === "HEAD") {
        if (!tls?.ecdhCurve) {
          if (standardWorks) return new Response(null, { status: 200 })
          throw new Error("standard handshake failed")
        }
        return new Response(null, { status: 200 })
      }
      if (!tls?.ecdhCurve) {
        if (standardWorks) return new Response("standard")
        throw Object.assign(new Error("reset"), { code: "ECONNRESET" })
      }
      return new Response("classical")
    }) as unknown as typeof fetch
    const remember = tlsFallbackFetch({ fetch: base, stall: 10, probe: 50, trust: 10, retry: 20 })
    expect(await (await remember("https://retry.example/")).text()).toBe("classical")
    expect(await (await remember("https://retry.example/")).text()).toBe("classical")

    standardWorks = true
    await delay(30)
    // Triggers a background recheck; the in-flight request still uses the classical curve.
    expect(await (await remember("https://retry.example/")).text()).toBe("classical")
    await delay(30)
    expect(await (await remember("https://retry.example/")).text()).toBe("standard")
  })
})
