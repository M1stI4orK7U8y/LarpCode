import { afterEach, describe, expect, test } from "bun:test"
import { authTokenFromCredentials } from "@/runtime/server/api"
import { requestResetLimits } from "./larpcode-reset-request"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("requestResetLimits", () => {
  test("uses the non-destructive rotate mode and authenticates when a password is set", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init })
      return Response.json({
        ok: true,
        deep: false,
        egress: { status: "rotated", mode: "warp", ip_before: "198.51.100.1", ip_after: "203.0.113.5" },
      })
    }) as typeof globalThis.fetch

    const body = await requestResetLimits("http://127.0.0.1:4096", "secret")

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("http://127.0.0.1:4096/_larpcode/reset-limits?mode=rotate")
    expect(calls[0]!.init?.method).toBe("POST")
    expect(calls[0]!.init?.headers).toEqual({
      "content-type": "application/json",
      authorization: `Basic ${authTokenFromCredentials({ password: "secret" })}`,
    })
    expect(body.egress).toMatchObject({ status: "rotated", mode: "warp" })
  })

  test("omits authorization without a password and surfaces server errors", async () => {
    let headers: Record<string, string> | undefined
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers = init?.headers as Record<string, string>
      return Response.json({ ok: false, error: "rotation unavailable" }, { status: 503 })
    }) as typeof globalThis.fetch

    await expect(requestResetLimits("http://127.0.0.1:4096")).rejects.toThrow("rotation unavailable")
    expect(headers).toEqual({ "content-type": "application/json" })
  })

  test("surfaces non-JSON HTTP failures", async () => {
    globalThis.fetch = (async () =>
      new Response("bad gateway", { status: 502 })) as unknown as typeof globalThis.fetch

    await expect(requestResetLimits("http://127.0.0.1:4096")).rejects.toThrow("HTTP 502")
  })
})
