import { describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  classifyHttp429Body,
  diagLogPath,
  formatHttp429Diagnostic,
  recordHttp429,
} from "@opencode/core/http429-diagnostics"

describe("HTTP 429 diagnostic line", () => {
  test("formats one redacted line with gateway headers, classification, and transport", () => {
    const body = JSON.stringify({
      error: { type: "FreeUsageLimitError", message: "Free usage limit reached" },
    })
    const line = formatHttp429Diagnostic({
      url: "https://api.opencode.ai/inference/chat/completions?secret=prompt",
      headers: new Headers({
        "x-request-id": "req_429",
        "retry-after": "3600",
        "cf-ray": "ray-429",
        server: "cloudflare",
      }),
      body,
      model: "opencode/deepseek-v4.1-flash-free",
      transport: "curl-impersonate",
    })
    expect(line).toContain("[provider] http=429")
    expect(line).toContain("host=api.opencode.ai")
    expect(line).toContain("path=/inference/chat/completions")
    expect(line).toContain("request_id=req_429")
    expect(line).toContain("retry_after=3600")
    expect(line).toContain(`body_bytes=${Buffer.byteLength(body, "utf8")}`)
    expect(line).toContain("model=opencode/deepseek-v4.1-flash-free")
    expect(line).toContain("classification=free-usage-limit")
    expect(line).toContain("transport=curl-impersonate")
    expect(line).toContain("server=cloudflare")
    expect(line).toContain("cf_ray=ray-429")
    expect(line).not.toContain("secret=prompt")
    expect(line).not.toContain("Free usage limit reached")
  })

  test("classifies quota, budget, and generic rate-limit bodies", () => {
    expect(classifyHttp429Body(JSON.stringify({ error: { type: "GoUsageLimitError" } }))).toBe("go-usage-limit")
    expect(classifyHttp429Body(JSON.stringify({ error: { type: "BudgetLimitError" } }))).toBe("budget-limit")
    expect(classifyHttp429Body(JSON.stringify({ error: { message: "rate limit exceeded" } }))).toBe("rate-limit")
    expect(classifyHttp429Body(JSON.stringify({ error: { code: "insufficient_quota" } }))).toBe("quota-exceeded")
    expect(classifyHttp429Body("")).toBe("rate-limit")
  })

  test("unknown or missing transports report unknown", () => {
    const base = { url: "https://api.kilo.ai/v1/chat", headers: {}, body: "" }
    expect(formatHttp429Diagnostic({ ...base, transport: "custom" })).toContain("transport=custom")
    expect(formatHttp429Diagnostic({ ...base, transport: "native" })).toContain("transport=native")
    expect(formatHttp429Diagnostic(base)).toContain("transport=unknown")
    expect(formatHttp429Diagnostic({ ...base, transport: "bogus" })).toContain("transport=unknown")
  })

  test("recordHttp429 always writes to larpcode-diag.log without prompt or body content", () => {
    const dir = join(tmpdir(), `larpcode-429-${process.pid}-${Date.now()}`)
    const previous = process.env.XDG_DATA_HOME
    const previousDiag = process.env.LARPCODE_DIAG
    delete process.env.LARPCODE_DIAG
    process.env.XDG_DATA_HOME = dir
    try {
      recordHttp429({
        url: "https://api.opencode.ai/inference/chat/completions",
        headers: { "x-request-id": "id-429", "retry-after": "60", "cf-ray": "ray-x", server: "cloudflare" },
        body: JSON.stringify({ error: { type: "FreeUsageLimitError", message: "private provider text" } }),
        model: "opencode/deepseek-v4.1-flash-free",
        transport: "native",
      })
      const text = require("node:fs").readFileSync(diagLogPath(), "utf8")
      expect(text).toContain("http=429")
      expect(text).toContain("host=api.opencode.ai")
      expect(text).toContain("request_id=id-429")
      expect(text).toContain("retry_after=60")
      expect(text).toContain("cf_ray=ray-x")
      expect(text).toContain("server=cloudflare")
      expect(text).toContain("classification=free-usage-limit")
      expect(text).toContain("transport=native")
      expect(text).not.toContain("private provider text")
    } finally {
      if (previous === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previous
      if (previousDiag === undefined) delete process.env.LARPCODE_DIAG
      else process.env.LARPCODE_DIAG = previousDiag
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
