import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AIError } from "@opencode/ai/effect"
import { RequestExecutor } from "@opencode/ai/route"
import { toSessionError } from "@opencode/core/session/to-session-error"
import {
  diagLogPath,
  formatHttp413Diagnostic,
  recordHttp413,
} from "@opencode/core/http413-diagnostics"

const failure = (input: { status: number; url?: string; body?: string; message?: string }) =>
  RequestExecutor.httpFailure({
    message: input.message ?? "Provider request failed",
    url: input.url ?? "https://api.kilo.ai/api/gateway/chat/completions",
    status: input.status,
    responseBody: input.body,
  })

describe("HTTP 413 payload guidance", () => {
  test("empty-body 413 maps to payload-too-large copy without Console wording", () => {
    const error = toSessionError(failure({ status: 413 }))
    expect(error.type).toBe("provider.invalid-request")
    expect(error.status).toBe(413)
    expect(error.message).toBe(
      "Request too large (HTTP 413): The provider rejected this before the model saw it. Remove large images or attachments, shorten the prompt, or compact the session and retry. Some providers report an exceeded context window as 413.",
    )
    expect(error.message).not.toMatch(/Console|reconnect/i)
  })

  test("413 with an exceeded context phrase classifies as context-overflow and keeps the provider message", () => {
    const error = toSessionError(
      failure({
        status: 413,
        message: "Input exceeded this model context window limit",
        body: JSON.stringify({ error: { message: "Input exceeded this model context window limit" } }),
      }),
    )
    expect(error.type).toBe("provider.invalid-request")
    expect(error.status).toBe(413)
    expect(error.message).toContain("context window")
    expect(error.message).not.toContain("Request too large (HTTP 413)")
  })

  test("HTTP 400 context phrase keeps the provider message", () => {
    const error = toSessionError(
      failure({
        status: 400,
        message: "prompt is too long",
        body: JSON.stringify({ error: { message: "prompt is too long" } }),
      }),
    )
    expect(error.type).toBe("provider.invalid-request")
    expect(error.status).toBe(400)
    expect(error.message).not.toContain("Request too large (HTTP 413)")
  })

  test("429 quota errors keep normal classification", () => {
    const error = toSessionError(
      failure({
        status: 429,
        body: JSON.stringify({ error: { type: "rate_limit_error", message: "Too many requests" } }),
      }),
    )
    expect(error.type).toBe("provider.rate-limit")
    expect(error.message).toContain("Kilo Free is busy. Try again or choose another provider.")
  })

  test("Kilo auth errors stay provider-auth", () => {
    const error = toSessionError(failure({ status: 401, body: JSON.stringify({ error: { message: "no" } }) }))
    expect(error.type).toBe("provider.auth")
    expect(error.message).not.toContain("Console")
  })
})

describe("HTTP 413 diagnostic line", () => {
  test("formats one redacted line with gateway headers and classification", () => {
    const line = formatHttp413Diagnostic({
      url: "https://api.kilo.ai/api/gateway/chat/completions?secret=1",
      headers: new Headers({
        "x-request-id": "req_abc",
        "content-length": "1234",
        server: "cloudflare",
        "cf-ray": "ray-1",
      }),
      body: JSON.stringify({ error: { message: "request entity too large" } }),
      model: "larpcode/free",
    })
    expect(line).toContain("[provider] http=413")
    expect(line).toContain("host=api.kilo.ai")
    expect(line).toContain("path=/api/gateway/chat/completions")
    expect(line).toContain("request_id=req_abc")
    expect(line).toContain("content_length=1234")
    expect(line).toContain("model=larpcode/free")
    expect(line).toContain("classification=payload-too-large")
    expect(line).toContain("server=cloudflare")
    expect(line).toContain("cf_ray=ray-1")
    expect(line).not.toContain("secret=1")
  })

  test("classification distinguishes context overflow bodies", () => {
    const line = formatHttp413Diagnostic({
      url: "https://api.kilo.ai/api/gateway/chat/completions",
      headers: {},
      body: JSON.stringify({ error: { message: "exceeded this model context window limit" } }),
      model: "larpcode/free",
    })
    expect(line).toContain("classification=context-overflow")
  })

  test("recordHttp413 always writes to larpcode-diag.log without prompt content", () => {
    const dir = join(tmpdir(), `larpcode-413-${process.pid}-${Date.now()}`)
    const previous = process.env.XDG_DATA_HOME
    process.env.XDG_DATA_HOME = dir
    try {
      recordHttp413({
        url: "https://api.kilo.ai/api/gateway/chat/completions",
        headers: { "x-request-id": "id-1", "content-length": "42" },
        body: JSON.stringify({ error: { message: "payload too large" } }),
        model: "larpcode/free",
      })
      const text = require("node:fs").readFileSync(diagLogPath(), "utf8")
      expect(text).toContain("http=413")
      expect(text).toContain("host=api.kilo.ai")
      expect(text).toContain("request_id=id-1")
      expect(text).toContain("content_length=42")
      expect(text).toContain("model=larpcode/free")
      expect(text).toContain("classification=payload-too-large")
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("works without LARPCODE_DIAG set and accepts header records", () => {
    const dir = join(tmpdir(), `larpcode-413-${process.pid}-${Date.now()}-b`)
    const previous = process.env.XDG_DATA_HOME
    const previousDiag = process.env.LARPCODE_DIAG
    delete process.env.LARPCODE_DIAG
    process.env.XDG_DATA_HOME = dir
    try {
      const line = recordHttp413({
        url: "https://example.com/v1/chat",
        headers: { "Content-Length": "0" },
      })
      expect(line).toContain("body_bytes=0")
      expect(line).toContain("classification=payload-too-large")
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
      if (previousDiag === undefined) delete process.env.LARPCODE_DIAG
      else process.env.LARPCODE_DIAG = previousDiag
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("AIError pass-through", () => {
  test("non-AIError remains unknown", () => {
    expect(toSessionError(new Error("boom"))).toEqual({ type: "unknown", message: "boom" })
  })

  test("AIError with payload-too-large gets guidance", () => {
    const error = new AIError({ reason: failure({ status: 413 }).reason })
    const mapped = toSessionError(error)
    expect(mapped.message.startsWith("Request too large (HTTP 413):")).toBe(true)
  })
})
