import { afterAll, afterEach, describe, expect } from "bun:test"
import { Context, Effect } from "effect"
import { sql } from "drizzle-orm"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { it } from "../../core/test/lib/effect"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-server-routes-test-"))
const configRoot = path.join(root, "config")
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_JB_CATALOG_URL",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
process.env.LARPCODE_EGRESS = "direct"
process.env.LARPCODE_AUTO_JB_CATALOG_URL = ""
delete process.env.LARPCODE_WARP_PROTOCOL
delete process.env.LARPCODE_AUTO_ROTATE
delete process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR

const { serveRoutes } = await import("./fixture/routes")
const { Database } = await import("@opencode/core/database/database")
const core = await import("@opencode/core/larpcode-abliterated")
const settings = await import("@opencode/util/larpcode-settings")
const state = await import("@opencode/util/larpcode-egress-state")
const history = await import("@opencode/util/larpcode-egress-history")
const router = await import("@opencode/util/larpcode-egress-router")
const service = await import("@opencode/core/larpcode-egress-service")

afterAll(() => {
  router.uninstallGlobalEgressFetch()
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

afterEach(() => {
  process.env.XDG_DATA_HOME = root
  process.env.LARPCODE_EGRESS = "direct"
  process.env.LARPCODE_AUTO_JB_CATALOG_URL = ""
  delete process.env.LARPCODE_WARP_PROTOCOL
  delete process.env.LARPCODE_AUTO_ROTATE
  delete process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR
  router.uninstallGlobalEgressFetch()
  service._resetEgressServiceForTests()
  state.resetEgressSnapshot()
  history.resetEgressHistory()
  fs.rmSync(path.join(root, "opencode"), { recursive: true, force: true })
})

function boot() {
  fs.mkdirSync(configRoot, { recursive: true })
  return serveRoutes({
    database: { path: ":memory:" },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: { directory: configRoot, project: false },
  })
}

type Routes = Awaited<ReturnType<typeof boot>> extends Effect.Effect<infer A, any, any> ? A : never

async function call(routes: Routes, method: string, route: string, body?: unknown, rawBody?: string) {
  const headers: Record<string, string> = {}
  if (body !== undefined || rawBody !== undefined) headers["content-type"] = "application/json"
  const response = await routes.fetch(`http://localhost${route}`, {
    method,
    headers,
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  })
  const text = await response.text()
  let json: any
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = text
  }
  return { status: response.status, json }
}

describe("LarpCode server routes", () => {
  it.live("exports and restores encrypted backups and validates the backup routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const pass = "correct horse battery"

      const initial = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/backup"))
      expect(initial.status).toBe(200)
      expect(initial.json).toEqual({
        ok: true,
        summary: {
          settings: { egress: "direct", autoRotate: true, keys: 0 },
          autoJb: { enabled: false, custom: false, presets: 0, localFiles: 0 },
          maxBytes: 8 * 1024 * 1024,
        },
      })

      // Seed state that must survive the round trip.
      const preset = core.savePreset("Server preset", "server preset instructions")
      core.setEnabled(true)
      core.setProfile(preset.id)
      const localDir = core.localProfilesDir()
      fs.mkdirSync(localDir, { recursive: true })
      fs.writeFileSync(path.join(localDir, "local.md"), "---\nid: local-one\nname: Local One\n---\nlocal body", "utf8")
      settings.set({ egress: "direct", autoRotate: false, autoRotateMaxPerHour: 12, resumeAfterRotation: false, egressIdentity: true })

      const summary = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/backup"))
      expect(summary.json.summary).toMatchObject({
        settings: { egress: "direct", autoRotate: false, keys: 6 },
        autoJb: { enabled: true, custom: false, presets: 1, localFiles: 1 },
      })

      const invalidJson = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", undefined, "{"))
      expect(invalidJson.status).toBe(400)
      expect(invalidJson.json).toEqual({ ok: false, error: "invalid JSON body" })
      const arrayBody = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", []))
      expect(arrayBody.status).toBe(400)
      expect(arrayBody.json).toEqual({ ok: false, error: "JSON object required" })
      const shortPass = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", { passphrase: "short" }))
      expect(shortPass.status).toBe(400)
      expect(shortPass.json).toEqual({ ok: false, error: "Passphrase must be at least 8 characters" })

      const exported = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/backup/export", { passphrase: pass }))
      expect(exported.status).toBe(200)
      expect(exported.json).toMatchObject({
        ok: true,
        filename: expect.stringMatching(/^larpcode-backup-\d{4}-\d{2}-\d{2}\.lcbak$/),
        settings: { egress: "direct", autoRotate: false, keys: 6 },
        autoJb: { enabled: true, custom: false, presets: 1, localFiles: 1 },
      })
      expect(exported.json.content).not.toContain("server preset instructions")
      expect(typeof exported.json.bytes).toBe("number")

      // Change state, then restore the export.
      core.setEnabled(false)
      core.deletePreset(preset.id)
      settings.set({ egress: "direct", autoRotate: true })
      fs.rmSync(localDir, { recursive: true, force: true })

      const missingContent = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass }),
      )
      expect(missingContent.status).toBe(400)
      expect(missingContent.json).toEqual({ ok: false, error: "backup content is required" })

      const tooLarge = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass, content: "x".repeat(10 * 1024 * 1024 + 1) }),
      )
      expect(tooLarge.status).toBe(413)
      expect(tooLarge.json).toEqual({ ok: false, error: "backup file is too large" })

      const wrongPass = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: "wrong passphrase", content: exported.json.content }),
      )
      expect(wrongPass.status).toBe(400)
      expect(wrongPass.json).toEqual({ ok: false, error: "Wrong passphrase, or the backup file is damaged" })

      const restored = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/backup/restore", { passphrase: pass, content: exported.json.content }),
      )
      expect(restored.status).toBe(200)
      expect(restored.json).toMatchObject({
        ok: true,
        restored: {
          settings: { keys: 6, egress: "direct" },
          autoJb: { enabled: true, presets: 1, localFiles: 1 },
        },
        egress: { ok: true, state: { mode: "direct", phase: "off" } },
      })
      expect(restored.json.restored.kept.length).toBe(2)
      expect(core.enabled()).toBe(true)
      expect(core.selection()).toBe(preset.id)
      expect(settings.resolved()).toMatchObject({ autoRotate: false, autoRotateMaxPerHour: 12, resumeAfterRotation: false, egressIdentity: true })
      expect(fs.existsSync(path.join(localDir, "local.md"))).toBe(true)
    }),
  )

  it.live("serves the egress readiness, preview, history, log, and burned-IP routes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()

      const readiness = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/readiness"))
      expect(readiness.status).toBe(200)
      expect(readiness.json).toMatchObject({
        ok: true,
        ready: true,
        mode: "direct",
        items: [{ id: "mode", ok: true, label: "Mode selected" }],
      })

      const missingPreview = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/preview", {}))
      expect(missingPreview.status).toBe(400)
      expect(missingPreview.json).toEqual({ ok: false, error: "url is required" })
      const badPreview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "not a url" }),
      )
      expect(badPreview.status).toBe(400)
      expect(badPreview.json).toMatchObject({ ok: false, error: "Enter a valid http(s) URL." })
      const ftpPreview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "ftp://example.com/file" }),
      )
      expect(ftpPreview.status).toBe(400)
      expect(ftpPreview.json).toMatchObject({ ok: false, error: "Only http and https URLs can be previewed." })
      const preview = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/preview", { url: "https://opencode.ai/v1" }),
      )
      expect(preview.status).toBe(200)
      expect(preview.json).toMatchObject({
        ok: true,
        host: "opencode.ai",
        mode: "direct",
        route: "direct",
        reason: "selected",
        needsTunnel: false,
        transport: "bun-proxy",
        ready: true,
      })

      const missingProbe = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/probe", {}))
      expect(missingProbe.status).toBe(400)
      expect(missingProbe.json).toEqual({ ok: false, error: "url is required" })
      const invalidProbe = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/egress/probe", { url: "not a url" }),
      )
      expect(invalidProbe.status).toBe(200)
      expect(invalidProbe.json).toMatchObject({ ok: false, error: "Enter a valid http(s) URL." })

      // History persistence is surfaced by the history route and clearing works.
      const now = Date.now()
      history.recordRotation({ status: "rotated", mode: "warp", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: now }, now)
      history.burnIp("203.0.113.1", "quota limit", "warp", now)
      history.noteIpUsage("203.0.113.2", { tokens: 42 }, now)
      const historyResponse = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/history"))
      expect(historyResponse.status).toBe(200)
      expect(historyResponse.json.rotations).toEqual([
        { status: "rotated", mode: "warp", ipBefore: "203.0.113.1", ipAfter: "203.0.113.2", at: now },
      ])
      expect(historyResponse.json.burned).toEqual([{ ip: "203.0.113.1", at: now, reason: "quota limit", mode: "warp" }])
      expect(historyResponse.json.usage).toEqual([
        { ip: "203.0.113.2", requests: 1, tokens: 42, firstAt: now, lastAt: now },
      ])

      const cleared = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/burned/clear"))
      expect(cleared.status).toBe(200)
      expect(cleared.json).toMatchObject({ ok: true, burned: [] })
      expect(history.burnedIps()).toEqual([])

      // The per-request log comes from the live snapshot, and the public
      // state never exposes tunnel credentials.
      state.setEgressSnapshot({
        mode: "warp",
        phase: "ready",
        exitIp: "203.0.113.2",
        warp: { httpUrl: "http://user:pass@127.0.0.1:41001", socksUrl: "socks5://user:pass@127.0.0.1:41002" },
      })
      state.markEgressRequest("warp", "api.opencode.ai", "selected", {
        status: 200,
        durationMs: 12,
        providerID: "opencode",
        modelID: "deepseek-v4.1-flash-free",
      })
      const log = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/log"))
      expect(log.status).toBe(200)
      expect(log.json.entries).toHaveLength(1)
      expect(log.json.entries[0]).toMatchObject({
        host: "api.opencode.ai",
        route: "warp",
        reason: "selected",
        status: 200,
        providerID: "opencode",
        modelID: "deepseek-v4.1-flash-free",
        ip: "203.0.113.2",
      })
      const publicState = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress"))
      expect(publicState.status).toBe(200)
      expect(publicState.json.state).toMatchObject({ mode: "warp", phase: "active", exitIp: "203.0.113.2" })
      expect(publicState.json.state.warp).toEqual({
        host: "127.0.0.1",
        httpPort: 41001,
        socksPort: 41002,
        ready: true,
      })
      expect(JSON.stringify(publicState.json)).not.toContain("user:pass")

      // The loopback-only client descriptor carries connection details.
      const client = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/egress/client"))
      expect(client.status).toBe(200)
      expect(client.json).toMatchObject({
        ok: true,
        mode: "warp",
        phase: "active",
        ready: true,
        exitIp: "203.0.113.2",
        warp: { httpUrl: "http://user:pass@127.0.0.1:41001" },
      })
      expect(client.json.lastRotation).toBeUndefined()

      const stopped = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/egress/stop"))
      expect(stopped.status).toBe(200)
      expect(stopped.json.state).toMatchObject({ mode: "warp", phase: "failed", step: "Stopped" })
    }),
  )

  it.live("rotates the selected egress on a mode=rotate usage reset while a bare reset stays shallow", () =>
    Effect.gen(function* () {
      const routes = yield* boot()

      const shallow = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits"))
      expect(shallow.status).toBe(200)
      expect(shallow.json).toEqual({ ok: true, deep: false })

      process.env.LARPCODE_EGRESS = "tor"
      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: {
          status: "failed",
          mode: "tor",
          step: "not-running",
        },
        warp: {
          status: "failed",
          mode: "tor",
          step: "not-running",
        },
      })
      expect(rotated.json.egress.error).toContain("Tor is not running")
    }),
  )

  it.live("usage resets clear the auto-rotate probe store without deleting sessions", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const { db } = Context.get(routes.context, Database.Service)
      const now = Date.now()
      yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
        VALUES ('prj_probe_keep', '/tmp/probe-keep', ${now}, ${now}, '[]')`)
      yield* db.run(sql`INSERT INTO session_v2 (
          id, project_id, slug, directory, version, title,
          cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated
        ) VALUES (
          'ses_probe_keep', 'prj_probe_keep', 'probe-keep', '/tmp/probe-keep', '1', 'Keep me too',
          1, 1, 1, 1, 1, 1, ${now}, ${now}
        )`)
      const probeFile = path.join(root, "opencode", "larpcode", "ip-probe.json")
      const seedProbe = () => {
        fs.mkdirSync(path.dirname(probeFile), { recursive: true })
        fs.writeFileSync(
          probeFile,
          JSON.stringify({
            sid: "ses_probe_old",
            count: 2,
            last_spent: { ip: "203.0.113.9", back_at: now + 60_000 },
            recent: ["ses_probe_old"],
          }),
          "utf8",
        )
      }

      seedProbe()
      history.burnIp("203.0.113.9", "quota limit", "warp")
      const shallow = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits"))
      expect(shallow.status).toBe(200)
      expect(shallow.json).toEqual({ ok: true, deep: false })
      expect(fs.existsSync(probeFile)).toBe(false)
      expect(history.burnedIps()).toEqual([])

      seedProbe()
      history.burnIp("203.0.113.9", "quota limit", "warp")
      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: { status: "failed", mode: "direct", step: "mode" },
      })
      expect(fs.existsSync(probeFile)).toBe(false)
      expect(history.burnedIps()).toEqual([])

      const kept = yield* db.get(sql`SELECT id, title FROM session_v2 WHERE id = 'ses_probe_keep'`)
      expect(kept).toEqual({ id: "ses_probe_keep", title: "Keep me too" })
      const project = yield* db.get(sql`SELECT id, worktree FROM project WHERE id = 'prj_probe_keep'`)
      expect(project).toEqual({ id: "prj_probe_keep", worktree: "/tmp/probe-keep" })
    }),
  )

  it.live("mode=rotate clears usage counters without deleting sessions or projects", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      const { db } = Context.get(routes.context, Database.Service)
      const now = Date.now()
      yield* db.run(sql`INSERT INTO project (id, worktree, time_created, time_updated, sandboxes)
        VALUES ('prj_reset_keep', '/tmp/reset-keep', ${now}, ${now}, '[]')`)
      yield* db.run(sql`INSERT INTO session_v2 (
          id, project_id, slug, directory, version, title,
          cost, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write,
          time_created, time_updated
        ) VALUES (
          'ses_reset_keep', 'prj_reset_keep', 'reset-keep', '/tmp/reset-keep', '1', 'Keep me',
          12.5, 100, 50, 10, 5, 5, ${now}, ${now}
        )`)

      const rotated = yield* Effect.promise(() => call(routes, "POST", "/_larpcode/reset-limits?mode=rotate"))
      expect(rotated.status).toBe(200)
      expect(rotated.json).toMatchObject({
        ok: true,
        deep: false,
        egress: { status: "failed", mode: "direct", step: "mode" },
      })

      const project = yield* db.get(sql`SELECT id, worktree FROM project WHERE id = 'prj_reset_keep'`)
      const session = yield* db.get(sql`SELECT id, title, cost, tokens_input, tokens_output, tokens_reasoning,
        tokens_cache_read, tokens_cache_write FROM session_v2 WHERE id = 'ses_reset_keep'`)
      expect(project).toEqual({ id: "prj_reset_keep", worktree: "/tmp/reset-keep" })
      expect(session).toEqual({
        id: "ses_reset_keep",
        title: "Keep me",
        cost: 0,
        tokens_input: 0,
        tokens_output: 0,
        tokens_reasoning: 0,
        tokens_cache_read: 0,
        tokens_cache_write: 0,
      })
    }),
  )

  it.live("validates warpProtocol and restarts an active WARP tunnel when the protocol changes", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      delete process.env.LARPCODE_EGRESS
      const masqueTunnel = {
        dir: root,
        configPath: path.join(root, "usque-config.json"),
        pidFile: path.join(root, "usque.pid"),
        logPath: path.join(root, "usque.log"),
        httpPort: 43011,
        username: "u",
        password: "p",
        httpUrl: "http://u:p@127.0.0.1:43011",
        exitIp: "2a09:bac5:50a:36e6::578:6",
      }
      const wireTunnel = {
        ...masqueTunnel,
        configPath: path.join(root, "wireproxy.conf"),
        pidFile: path.join(root, "wireproxy.pid"),
        logPath: path.join(root, "wireproxy.log"),
        socksPort: 43012,
        socksUrl: "socks5://u:p@127.0.0.1:43012",
        exitIp: "203.0.113.20",
      }
      let setupMasqueCalls = 0
      let setupWarpCalls = 0
      service._resetEgressServiceForTests({
        stopWarp: async () => {},
        stopMasque: async () => {},
        stopTor: async () => {},
        setupMasque: async () => {
          setupMasqueCalls += 1
          return { ok: true as const, tunnel: masqueTunnel }
        },
        setupWarp: async () => {
          setupWarpCalls += 1
          return { ok: true as const, tunnel: wireTunnel }
        },
      })

      const initial = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/settings"))
      expect(initial.status).toBe(200)
      expect(initial.json.settings.warpProtocol).toBe("masque")
      expect(initial.json.sources.warpProtocol).toBe("default")
      expect(initial.json.egressState).toMatchObject({ mode: "direct", phase: "off" })

      const bad = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "quic" }),
      )
      expect(bad.status).toBe(400)
      expect(bad.json).toEqual({ ok: false, error: "warpProtocol must be wireguard or masque" })
      expect(settings.resolved().warpProtocol).toBe("masque")

      const startMasque = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { egress: "warp" }),
      )
      expect(startMasque.status).toBe(200)
      expect(startMasque.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "masque" },
        egressState: { mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp },
      })
      expect(setupMasqueCalls).toBe(1)
      expect(setupWarpCalls).toBe(0)

      const toWireguard = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "wireguard" }),
      )
      expect(toWireguard.status).toBe(200)
      expect(toWireguard.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "wireguard" },
        sources: { warpProtocol: "file" },
        egressState: { mode: "warp", phase: "ready", exitIp: wireTunnel.exitIp },
      })
      expect(setupWarpCalls).toBe(1)

      // Re-posting the same protocol does not restart the live tunnel.
      const same = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "wireguard" }),
      )
      expect(same.status).toBe(200)
      expect(same.json.ok).toBe(true)
      expect(setupWarpCalls).toBe(1)

      yield* Effect.promise(() => call(routes, "POST", "/_larpcode/settings", { egress: "direct" }))
      const savedOnly = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "masque" }),
      )
      expect(savedOnly.status).toBe(200)
      expect(savedOnly.json.settings).toMatchObject({ egress: "direct", warpProtocol: "masque" })
      expect(savedOnly.json.egressState).toMatchObject({ mode: "direct", phase: "off" })
      expect(setupMasqueCalls).toBe(1)

      // A protocol change while persisted egress is WARP restarts WARP even if
      // the in-memory snapshot was seeded as Direct.
      settings.set({ egress: "warp", warpProtocol: "wireguard" })
      state.setEgressSnapshot({ mode: "direct", phase: "off" })
      const restartMasque = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { warpProtocol: "masque" }),
      )
      expect(restartMasque.status).toBe(200)
      expect(restartMasque.json).toMatchObject({
        ok: true,
        settings: { egress: "warp", warpProtocol: "masque" },
        egressState: { mode: "warp", phase: "ready", exitIp: masqueTunnel.exitIp },
      })
      expect(setupMasqueCalls).toBe(2)
    }),
  )

  it.live("validates new settings fields and refreshes the Auto JB catalog through the content route", () =>
    Effect.gen(function* () {
      const routes = yield* boot()
      delete process.env.LARPCODE_AUTO_JB_CATALOG_URL

      const badBool = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { resumeAfterRotation: "yes" }),
      )
      expect(badBool.status).toBe(400)
      expect(badBool.json).toEqual({ ok: false, error: "resumeAfterRotation must be a boolean" })

      const badNumber = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbCatalogTtlHours: 0 }),
      )
      expect(badNumber.status).toBe(400)
      expect(badNumber.json).toEqual({ ok: false, error: "autoJbCatalogTtlHours must be at least 1" })

      const badUrl = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", { autoJbCatalogUrl: "ftp://example.com/catalog.json" }),
      )
      expect(badUrl.status).toBe(400)
      expect(badUrl.json).toEqual({ ok: false, error: "autoJbCatalogUrl must be an http(s) URL or empty" })

      const saved = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/settings", {
          resumeAfterRotation: false,
          egressIdentity: true,
          autoJbCatalogUrl: "https://example.test/catalog.json",
          autoJbCatalogTtlHours: 3,
        }),
      )
      expect(saved.status).toBe(200)
      expect(saved.json.settings).toMatchObject({
        resumeAfterRotation: false,
        egressIdentity: true,
        autoJbCatalogUrl: "https://example.test/catalog.json",
        autoJbCatalogTtlHours: 3,
      })
      expect(saved.json.autoJb.catalog).toMatchObject({ url: "https://example.test/catalog.json", ttlHours: 3 })

      // Restore the catalog URL to the empty (disabled) override for the
      // content route refresh check below.
      settings.set({ autoJbCatalogUrl: "" })
      const both = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated/content", { profile: "auto", refreshCatalog: true }),
      )
      expect(both.status).toBe(400)
      expect(both.json.error).toContain("exactly one of profile, content, reset, preset, deletePreset, or refreshCatalog")

      const refresh = yield* Effect.promise(() =>
        call(routes, "POST", "/_larpcode/abliterated/content", { refreshCatalog: true }),
      )
      expect(refresh.status).toBe(200)
      expect(refresh.json.refresh).toMatchObject({ ok: false, source: "none", error: "Auto JB catalog URL is empty" })
      expect(refresh.json.catalog).toMatchObject({ url: "", ttlHours: 3 })

      const content = yield* Effect.promise(() => call(routes, "GET", "/_larpcode/abliterated/content"))
      expect(content.status).toBe(200)
      expect(content.json.catalog.url).toBe("")
      expect(Array.isArray(content.json.profiles)).toBe(true)
    }),
  )
})
