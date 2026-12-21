import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveAsset } from "../src/larpcode-egress-manifest.js"
import { findImpersonate } from "../src/larpcode-dependencies.js"
import {
  cleanProxyEnv,
  impersonateAvailable,
  impersonateFetch,
  impersonateProxyArgs,
  ownProxy,
  parseResponseHead,
} from "../src/larpcode-impersonate-fetch.js"

const bytes = (input: string) => Buffer.from(input, "utf8")
const contentType = (head: ReturnType<typeof parseResponseHead>) =>
  head?.headers.find(([name]: [string, string]) => name.toLowerCase() === "content-type")?.[1]

describe("curl-impersonate response head", () => {
  test("skips the proxy CONNECT block and keeps the real 429", () => {
    const head = parseResponseHead(
      bytes(
        "HTTP/1.1 200 Connection established\r\n" +
          "Proxy-Agent: warp\r\n" +
          "\r\n" +
          "HTTP/1.1 429 Too Many Requests\r\n" +
          "Content-Type: application/json\r\n" +
          "Retry-After: 2231\r\n" +
          "\r\n" +
          '{"type":"error","error":{"type":"FreeUsageLimitError"}}',
      ),
    )
    expect(head?.status).toBe(429)
    expect(contentType(head)).toBe("application/json")
    expect(head && head.bodyOffset).toBeDefined()
  })

  test("keeps a plain SSE response intact", () => {
    const head = parseResponseHead(
      bytes("HTTP/2 200 \r\n" + "content-type: text/event-stream\r\n" + "\r\n" + 'data: {"choices":[]}\r\n\r\n'),
    )
    expect(head?.status).toBe(200)
    expect(contentType(head)).toBe("text/event-stream")
  })

  test("skips an informational 100 Continue block", () => {
    const head = parseResponseHead(
      bytes(
        "HTTP/1.1 100 Continue\r\n" +
          "\r\n" +
          "HTTP/1.1 200 OK\r\n" +
          "Content-Type: text/event-stream\r\n" +
          "\r\n" +
          "data: x\r\n\r\n",
      ),
    )
    expect(head?.status).toBe(200)
    expect(contentType(head)).toBe("text/event-stream")
  })

  test("skips a proxy CONNECT block that says 200 OK when a proxy is in use", () => {
    const head = parseResponseHead(
      bytes(
        "HTTP/1.1 200 OK\r\n" +
          "\r\n" +
          "HTTP/1.1 429 Too Many Requests\r\n" +
          "Content-Type: application/json\r\n" +
          "Retry-After: 156\r\n" +
          "\r\n" +
          '{"type":"error","error":{"type":"FreeUsageLimitError"}}',
      ),
      true,
    )
    expect(head?.status).toBe(429)
    expect(contentType(head)).toBe("application/json")
  })

  test("handles LF-only proxy blocks", () => {
    const head = parseResponseHead(
      bytes(
        "HTTP/1.1 200 Connection established\n" +
          "\n" +
          "HTTP/1.1 403 Forbidden\n" +
          "Content-Type: application/json\n" +
          "\n" +
          "denied",
      ),
    )
    expect(head?.status).toBe(403)
    expect(contentType(head)).toBe("application/json")
  })
})

describe("curl-impersonate Direct/own proxy semantics", () => {
  test("resolves the user's own HTTP proxy like reference own_proxy", () => {
    expect(ownProxy({ HTTPS_PROXY: "http://proxy.corp:3128" })).toBe("http://proxy.corp:3128")
    expect(ownProxy({ http_proxy: "proxy.corp:8080" })).toBe("http://proxy.corp:8080")
    expect(ownProxy({ HTTPS_PROXY: "  proxy.corp:3128  " })).toBe("http://proxy.corp:3128")
    expect(ownProxy({ ALL_PROXY: "http://all.corp:3128" })).toBe("http://all.corp:3128")
    expect(ownProxy({ all_proxy: "all.corp:3128" })).toBe("http://all.corp:3128")
    expect(ownProxy({ HTTPS_PROXY: "   ", HTTP_PROXY: "http://proxy.corp:3128" })).toBe("http://proxy.corp:3128")
    expect(ownProxy({ HTTPS_PROXY: "", http_proxy: "proxy.corp:8080" })).toBe("http://proxy.corp:8080")
    expect(ownProxy({})).toBeUndefined()
  })

  test("ignores non-http proxies without falling through to later env keys", () => {
    expect(ownProxy({ HTTPS_PROXY: "socks5://127.0.0.1:1080" })).toBeUndefined()
    expect(ownProxy({ HTTPS_PROXY: "https://proxy.corp:443" })).toBeUndefined()
    expect(ownProxy({ ALL_PROXY: "socks5://127.0.0.1:1080" })).toBeUndefined()
    expect(
      ownProxy({ HTTPS_PROXY: "socks5://127.0.0.1:1080", HTTP_PROXY: "http://proxy.corp:3128" }),
    ).toBeUndefined()
    expect(ownProxy({ HTTPS_PROXY: "http://[bad" })).toBeUndefined()
  })

  test("ignores LarpCode's own loopback proxy ports but keeps other local proxies", () => {
    for (const port of [18118, 18119, 18120, 19050, 40000, 40001]) {
      expect(ownProxy({ HTTPS_PROXY: `http://127.0.0.1:${port}` }), String(port)).toBeUndefined()
    }
    expect(ownProxy({ HTTPS_PROXY: "http://localhost:40000" })).toBeUndefined()
    expect(ownProxy({ HTTPS_PROXY: "http://[::1]:18120" })).toBeUndefined()
    expect(ownProxy({ HTTPS_PROXY: "http://127.0.0.1:1080" })).toBe("http://127.0.0.1:1080")
    expect(ownProxy({ HTTPS_PROXY: "http://localhost:3128" })).toBe("http://localhost:3128")
  })

  test("Direct passes the user's proxy explicitly, otherwise disables proxies", () => {
    expect(impersonateProxyArgs("https://opencode.ai/v1", undefined, {})).toEqual({
      args: ["--noproxy", "*"],
      proxy: undefined,
    })
    expect(
      impersonateProxyArgs("https://opencode.ai/v1", undefined, { HTTPS_PROXY: "proxy.corp:3128" }),
    ).toEqual({
      args: ["-x", "http://proxy.corp:3128"],
      proxy: "http://proxy.corp:3128",
    })
    expect(
      impersonateProxyArgs("https://opencode.ai/v1", undefined, { ALL_PROXY: "socks5://127.0.0.1:1080" }),
    ).toEqual({
      args: ["--noproxy", "*"],
      proxy: undefined,
    })
  })

  test("explicit null and explicit tunnel proxies bypass environment", () => {
    expect(impersonateProxyArgs("https://opencode.ai/v1", null, { HTTPS_PROXY: "http://proxy.corp:3128" })).toEqual({
      args: ["--noproxy", "*"],
      proxy: undefined,
    })
    expect(
      impersonateProxyArgs("https://opencode.ai/v1", "http://user:pass@127.0.0.1:41001", {
        NO_PROXY: "opencode.ai",
      }),
    ).toEqual({
      args: ["-x", "http://user:pass@127.0.0.1:41001"],
      proxy: "http://user:pass@127.0.0.1:41001",
    })
    expect(impersonateProxyArgs("https://opencode.ai/v1", "socks5h://127.0.0.1:42001", {})).toEqual({
      args: ["-x", "socks5h://127.0.0.1:42001"],
      proxy: "socks5h://127.0.0.1:42001",
    })
    expect(impersonateProxyArgs("http://127.0.0.1:4096/", "http://proxy.corp:3128", {})).toEqual({
      args: ["--noproxy", "*"],
      proxy: undefined,
    })
  })

  test("child env drops proxy and NO_PROXY variables so curl cannot override the route", () => {
    const env = cleanProxyEnv({
      PATH: "C:/bin",
      HTTPS_PROXY: "http://proxy.corp:3128",
      https_proxy: "http://proxy.corp:3128",
      HTTP_PROXY: "http://proxy.corp:3128",
      http_proxy: "http://proxy.corp:3128",
      ALL_PROXY: "socks5://127.0.0.1:1080",
      all_proxy: "socks5://127.0.0.1:1080",
      NO_PROXY: "opencode.ai",
      no_proxy: "opencode.ai",
    })
    expect(env).toEqual({ PATH: "C:/bin" })
  })
})

describe("curl-impersonate resolver parity", () => {
  test("uses the shared lookup order, disable values, and fail-closed overrides", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-impersonate-resolver-"))
    const binary = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"
    const binDir = path.join(root, "bin")
    fs.mkdirSync(binDir, { recursive: true })
    const onPath = path.join(binDir, binary)
    fs.writeFileSync(onPath, "binary")
    const logFile = path.join(root, "xdg", "opencode", "log", "larpcode-diag.log")
    const readLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "")
    const saved = {
      PATH: process.env.PATH,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      LARPCODE_CURL_IMPERSONATE: process.env.LARPCODE_CURL_IMPERSONATE,
    }
    try {
      process.env.PATH = binDir
      process.env.XDG_DATA_HOME = path.join(root, "xdg")
      delete process.env.LARPCODE_CURL_IMPERSONATE

      expect(impersonateAvailable()).toBe(true)
      expect(findImpersonate()).toBe(onPath)
      expect(readLog()).toContain(`[impersonate] binary resolved from path at ${onPath}`)

      const disabled = "none"
      process.env.LARPCODE_CURL_IMPERSONATE = disabled
      expect(impersonateAvailable()).toBe(false)
      expect(impersonateAvailable()).toBe(false)
      expect(findImpersonate()).toBeUndefined()
      expect(readLog()).toContain(
        "[impersonate] disabled by LARPCODE_CURL_IMPERSONATE — no fallback to another binary",
      )
      expect(readLog().match(/\[impersonate\] disabled by LARPCODE_CURL_IMPERSONATE/g)).toHaveLength(1)
      await expect(impersonateFetch("https://opencode.ai/v1", undefined)).rejects.toThrow(
        "curl-impersonate binary is unavailable",
      )

      for (const value of ["", "0", "NONE"]) {
        process.env.LARPCODE_CURL_IMPERSONATE = value
        expect(impersonateAvailable(), value).toBe(false)
        expect(findImpersonate(), value).toBeUndefined()
      }

      const missing = path.join(root, "missing-curl-impersonate")
      process.env.LARPCODE_CURL_IMPERSONATE = missing
      expect(impersonateAvailable()).toBe(false)
      expect(findImpersonate()).toBeUndefined()
      expect(readLog()).toContain(
        `[impersonate] LARPCODE_CURL_IMPERSONATE points to a missing binary at ${missing} — fails closed (no fallback)`,
      )

      const custom = path.join(root, "custom", binary)
      fs.mkdirSync(path.dirname(custom), { recursive: true })
      fs.writeFileSync(custom, "binary")
      process.env.LARPCODE_CURL_IMPERSONATE = custom
      expect(impersonateAvailable()).toBe(true)
      expect(findImpersonate()).toBe(custom)
      expect(readLog()).toContain(`[impersonate] binary resolved from LARPCODE_CURL_IMPERSONATE at ${custom}`)

      // Managed user-data installs are visible to both the router and the
      // subprocess transport.
      delete process.env.LARPCODE_CURL_IMPERSONATE
      process.env.PATH = ""
      const asset = resolveAsset("impersonate")!
      const managedDir = path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate", asset.version)
      fs.mkdirSync(managedDir, { recursive: true })
      const managed = path.join(managedDir, asset.binary)
      fs.writeFileSync(managed, "binary")
      fs.writeFileSync(
        path.join(managedDir, "manifest.json"),
        JSON.stringify({ id: "impersonate", version: asset.version, sha256: asset.sha256 }),
      )
      expect(impersonateAvailable()).toBe(true)
      expect(findImpersonate()).toBe(managed)
      expect(readLog()).toContain(`[impersonate] binary resolved from managed at ${managed}`)
    } finally {
      if (saved.PATH === undefined) delete process.env.PATH
      else process.env.PATH = saved.PATH
      if (saved.XDG_DATA_HOME === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = saved.XDG_DATA_HOME
      if (saved.LARPCODE_CURL_IMPERSONATE === undefined) delete process.env.LARPCODE_CURL_IMPERSONATE
      else process.env.LARPCODE_CURL_IMPERSONATE = saved.LARPCODE_CURL_IMPERSONATE
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
