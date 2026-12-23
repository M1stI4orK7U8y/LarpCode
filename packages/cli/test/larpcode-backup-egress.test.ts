import { afterAll, afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { dependencyNoticeText, writeDependencyNotice } from "../src/commands/handlers/egress/shared"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-cli-backup-test-"))
const cliEntry = path.join(import.meta.dir, "../src/index.ts")
const originalFetch = globalThis.fetch

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
})

afterAll(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(root, { recursive: true, force: true })
})

function cleanEnv(overrides: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...isolatedEnv(root), ...overrides }
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key]
  return env as Record<string, string>
}

async function runCli(args: string[], env?: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "run", cliEntry, ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: env ?? cleanEnv(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

type StubState = {
  requests: Array<{ path: string; body: unknown }>
  exportStatus: number
  exportBody: Record<string, unknown>
  restoreStatus: number
  restoreBody: Record<string, unknown>
}

async function stubServer(initial: Partial<StubState> = {}) {
  const state: StubState = {
    requests: [],
    exportStatus: 200,
    exportBody: {},
    restoreStatus: 200,
    restoreBody: {},
    ...initial,
  }
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") {
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
      }
      if (url.pathname === "/_larpcode/egress/client") return Response.json({ ok: false }, { status: 404 })
      if (url.pathname === "/_larpcode/backup/export" || url.pathname === "/_larpcode/backup/restore") {
        const body: unknown = await request.json().catch(() => undefined)
        state.requests.push({ path: url.pathname, body })
        const exportRoute = url.pathname.endsWith("/export")
        return Response.json(exportRoute ? state.exportBody : state.restoreBody, {
          status: exportRoute ? state.exportStatus : state.restoreStatus,
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { state, url: server.url.toString(), stop: () => server.stop(true) }
}

describe("CLI missing-dependency notices", () => {
  test("builds notices for tunnel dependency failures and ignores other errors", () => {
    const warp = dependencyNoticeText({ mode: "warp", step: "dependency", error: "wireproxy was not found" })
    expect(warp).toContain("Network dependency: Cloudflare WARP needs wireproxy and wgcf.")
    expect(warp).toContain("larpcode egress setup")
    expect(warp).toContain("larpcode egress mode direct")

    const masque = dependencyNoticeText({ mode: "warp", protocol: "masque", step: "dependency", error: "usque was not found" })
    expect(masque).toContain("Network dependency: Cloudflare WARP needs usque.")
    expect(masque).toContain("larpcode egress setup")

    const tor = dependencyNoticeText({ mode: "tor", error: "Tor binary was not found (bundled, managed, or PATH)" })
    expect(tor).toContain("Network dependency: Tor needs Tor.")
    expect(tor).toContain("install it")

    expect(dependencyNoticeText({ mode: "warp", step: "trace", error: "warp=off" })).toBeUndefined()
    expect(dependencyNoticeText({ mode: "direct", error: "whatever" })).toBeUndefined()
  })

  test("writeDependencyNotice prints only dependency failures to stderr", () => {
    const writes: string[] = []
    const original = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
      return true
    }) as typeof process.stderr.write
    try {
      expect(writeDependencyNotice({ mode: "warp", step: "trace", error: "warp=off" })).toBe(false)
      expect(writes).toEqual([])
      expect(writeDependencyNotice({ mode: "tor", step: "dependency", error: "missing tor" })).toBe(true)
      expect(writes.join("")).toContain("Network dependency: Tor needs Tor.")
      expect(writes.join("")).toContain("\n")
    } finally {
      process.stderr.write = original
    }
  })
})

describe("CLI backup commands", () => {
  test("export writes the returned backup file and accepts the passphrase from a flag or environment", async () => {
    const stub = await stubServer()
    const content = JSON.stringify({ format: "larpcode-backup", data: "ciphertext" })
    stub.state.exportBody = {
      ok: true,
      filename: "larpcode-backup-2026-01-02.lcbak",
      content,
      bytes: content.length,
      created: "2026-01-02T03:04:05.000Z",
      settings: { egress: "warp", keys: 4 },
      autoJb: { enabled: true, presets: 2, localFiles: 1 },
    }
    try {
      const outFile = path.join(root, "flag.lcbak")
      const pass = "correct horse battery"
      const result = await runCli([
        "--server",
        stub.url,
        "backup",
        "export",
        outFile,
        "--passphrase",
        pass,
      ])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("LarpCode backup exported")
      expect(result.stdout).toContain(`file        ${outFile}`)
      expect(result.stdout).toContain("settings    egress=warp keys=4")
      expect(result.stdout).toContain("auto jb     enabled=yes sets=2 local=1")
      expect(fs.readFileSync(outFile, "utf8")).toBe(content)
      expect(stub.state.requests).toEqual([{ path: "/_larpcode/backup/export", body: { passphrase: pass } }])

      const envFile = path.join(root, "env.lcbak")
      const envResult = await runCli(["--server", stub.url, "backup", "export", envFile], cleanEnv({ LARPCODE_BACKUP_PASSPHRASE: "env passphrase" }))
      expect(envResult.exitCode).toBe(0)
      expect(envResult.stderr).toBe("")
      expect(fs.readFileSync(envFile, "utf8")).toBe(content)
      expect(stub.state.requests[1]).toEqual({ path: "/_larpcode/backup/export", body: { passphrase: "env passphrase" } })
    } finally {
      await stub.stop()
    }
  })

  test("export reports a missing passphrase and server-side export errors", async () => {
    const stub = await stubServer({ exportStatus: 400, exportBody: { ok: false, error: "Passphrase must be at least 8 characters" } })
    try {
      const noPass = await runCli(["--server", stub.url, "backup", "export", path.join(root, "x.lcbak")], cleanEnv({ LARPCODE_BACKUP_PASSPHRASE: undefined }))
      expect(noPass.exitCode).toBe(1)
      expect(noPass.stderr).toContain("A backup passphrase is required. Pass --passphrase or set LARPCODE_BACKUP_PASSPHRASE.")
      expect(stub.state.requests).toHaveLength(0)

      const rejected = await runCli(["--server", stub.url, "backup", "export", path.join(root, "y.lcbak"), "--passphrase", "short"])
      expect(rejected.exitCode).toBe(1)
      expect(rejected.stderr).toContain("Passphrase must be at least 8 characters")
      expect(fs.existsSync(path.join(root, "y.lcbak"))).toBe(false)
    } finally {
      await stub.stop()
    }
  })

  test("restore reports restored settings, egress status, and missing-dependency notices", async () => {
    const stub = await stubServer({
      restoreBody: {
        ok: true,
        restored: {
          settings: { egress: "direct", keys: 2 },
          autoJb: { enabled: true, presets: 1, localFiles: 2 },
          kept: ["larpcode-settings.json.before-restore-1", "larpcode-abliterated.json.before-restore-1"],
        },
        egress: { ok: true, state: { mode: "direct", phase: "off" } },
      },
    })
    try {
      const file = path.join(root, "backup.lcbak")
      fs.writeFileSync(file, "encrypted backup body", "utf8")
      const result = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "correct horse battery",
      ])
      expect(result.exitCode).toBe(0)
      expect(result.stderr).toBe("")
      expect(result.stdout).toContain("LarpCode backup restored")
      expect(result.stdout).toContain("settings    egress=direct keys=2")
      expect(result.stdout).toContain("auto jb     enabled=yes sets=1 local=2")
      expect(result.stdout).toContain(
        "kept        larpcode-settings.json.before-restore-1, larpcode-abliterated.json.before-restore-1",
      )
      expect(result.stdout).toContain("egress      direct")
      expect(stub.state.requests[0]).toEqual({
        path: "/_larpcode/backup/restore",
        body: { passphrase: "correct horse battery", content: "encrypted backup body" },
      })

      stub.state.restoreBody = {
        ok: true,
        restored: {
          settings: { egress: "warp", keys: 4 },
          autoJb: { enabled: false, presets: 0, localFiles: 0 },
        },
        egress: { ok: false, error: "Missing WARP dependency: wireproxy=missing wgcf=missing" },
      }
      const failedEgress = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "correct horse battery",
      ])
      expect(failedEgress.exitCode).toBe(1)
      expect(failedEgress.stderr).toBe("")
      expect(failedEgress.stdout).toContain("egress      not applied: Missing WARP dependency")
      expect(failedEgress.stdout).toContain("Network dependency: Cloudflare WARP needs wireproxy and wgcf.")
      expect(failedEgress.stdout).toContain("larpcode egress mode direct")

      stub.state.restoreBody = { ok: false, error: "Wrong passphrase, or the backup file is damaged" }
      stub.state.restoreStatus = 400
      const wrongPass = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        file,
        "--passphrase",
        "wrong passphrase",
      ])
      expect(wrongPass.exitCode).toBe(1)
      expect(wrongPass.stderr).toContain("Wrong passphrase, or the backup file is damaged")

      const missing = await runCli([
        "--server",
        stub.url,
        "backup",
        "restore",
        path.join(root, "absent.lcbak"),
        "--passphrase",
        "correct horse battery",
      ])
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toContain("Could not read backup file")
    } finally {
      await stub.stop()
    }
  })

  test("egress status reports local settings and dependencies without a server", async () => {
    const result = await runCli(["egress", "status", "--json"])
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe("")
    const body = JSON.parse(result.stdout) as {
      ok: boolean
      server: null
      state: null
      settings: { mode: string; source: string; protocol: string; protocolSource: string; path: string }
      dependencies: Array<{ id: string }>
    }
    expect(body.ok).toBe(true)
    expect(body.server).toBeNull()
    expect(body.state).toBeNull()
    expect(body.settings.mode).toBe("direct")
    expect(body.settings.source).toBe("default")
    expect(body.settings.protocol).toBe("masque")
    expect(body.settings.protocolSource).toBe("default")
    expect(body.dependencies.map((dependency) => dependency.id)).toEqual([
      "wireproxy",
      "wgcf",
      "usque",
      "tor",
      "impersonate",
    ])
  })

  test("egress mode persists the WARP protocol offline and rejects --protocol for non-warp modes", async () => {
    const env = cleanEnv({ LARPCODE_WARP_PROTOCOL: undefined })
    const invalid = await runCli(["egress", "mode", "direct", "--protocol", "masque"], env)
    expect(invalid.exitCode).toBe(1)
    expect(invalid.stderr).toContain("--protocol applies only to warp mode.")
    expect(fs.existsSync(path.join(root, "data", "opencode", "larpcode-settings.json"))).toBe(false)

    const wireguard = await runCli(["egress", "mode", "warp", "--protocol", "wireguard"], env)
    expect(wireguard.exitCode).toBe(0)
    expect(wireguard.stderr).toBe("")
    expect(wireguard.stdout).toContain("mode           warp (file)")
    expect(wireguard.stdout).toContain("protocol       wireguard")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "larpcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "wireguard",
    })

    const status = await runCli(["egress", "status", "--json"], env)
    expect(status.exitCode).toBe(0)
    const body = JSON.parse(status.stdout) as {
      settings: { mode: string; source: string; protocol: string; protocolSource: string }
    }
    expect(body.settings).toMatchObject({
      mode: "warp",
      source: "file",
      protocol: "wireguard",
      protocolSource: "file",
    })

    const masque = await runCli(["egress", "mode", "warp", "--protocol", "masque"], env)
    expect(masque.exitCode).toBe(0)
    expect(masque.stdout).toContain("protocol       masque")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "larpcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "masque",
    })

    const defaultProtocol = await runCli(["egress", "mode", "warp"], env)
    expect(defaultProtocol.exitCode).toBe(0)
    expect(defaultProtocol.stdout).toContain("protocol       masque")
    expect(JSON.parse(fs.readFileSync(path.join(root, "data", "opencode", "larpcode-settings.json"), "utf8"))).toEqual({
      egress: "warp",
      forceTor: false,
      warpProtocol: "masque",
    })

    const envOverride = await runCli(["egress", "mode", "warp"], cleanEnv({ LARPCODE_WARP_PROTOCOL: "wireguard" }))
    expect(envOverride.exitCode).toBe(0)
    expect(envOverride.stdout).toContain("protocol       wireguard")
  })

  test("egress mode posts --protocol to a running server and reports its protocol failure notice", async () => {
    const state = {
      requests: [] as Array<{ path: string; body: unknown }>,
      response: {
        ok: true,
        egressState: { mode: "warp", phase: "ready", step: "trace", exitIp: "2a09:bac5:50c:1937::283:17" },
      } as Record<string, unknown>,
      status: 200,
    }
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info") {
          return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: "/tmp/opencode" } })
        }
        if (url.pathname === "/_larpcode/settings" && request.method === "POST") {
          const body: unknown = await request.json().catch(() => undefined)
          state.requests.push({ path: url.pathname, body })
          return Response.json(state.response, { status: state.status })
        }
        if (url.pathname === "/_larpcode/egress/client") return Response.json({ ok: false }, { status: 404 })
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const ok = await runCli([
        "--server",
        server.url.toString(),
        "egress",
        "mode",
        "warp",
        "--protocol",
        "wireguard",
      ])
      expect(ok.exitCode).toBe(0)
      expect(state.requests).toEqual([
        { path: "/_larpcode/settings", body: { egress: "warp", warpProtocol: "wireguard" } },
      ])
      expect(ok.stdout).toContain("net:warp 2a09:bac5:50c:1937::283:17")

      state.status = 500
      state.response = {
        ok: false,
        error: "usque was not found (bundled, managed install, or PATH).",
        egressState: {
          mode: "warp",
          phase: "failed",
          step: "dependency",
          error: "usque was not found (bundled, managed install, or PATH).",
        },
      }
      const failed = await runCli([
        "--server",
        server.url.toString(),
        "egress",
        "mode",
        "warp",
        "--protocol",
        "masque",
      ])
      expect(failed.exitCode).toBe(1)
      expect(state.requests[1]).toEqual({
        path: "/_larpcode/settings",
        body: { egress: "warp", warpProtocol: "masque" },
      })
      expect(failed.stderr).toContain("Network dependency: Cloudflare WARP needs usque.")
    } finally {
      await server.stop(true)
    }
  })
})
