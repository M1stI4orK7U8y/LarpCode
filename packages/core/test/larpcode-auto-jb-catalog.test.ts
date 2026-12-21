import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-auto-jb-catalog-test-"))
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_AUTO_JB_CATALOG_URL",
  "LARPCODE_AUTO_JB_CATALOG_TTL_HOURS",
] as const
const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const catalog = await import("@opencode/core/larpcode-auto-jb-catalog")
const abliterated = await import("@opencode/core/larpcode-abliterated")
const settings = await import("@opencode/util/larpcode-settings")

const CATALOG_URL = "https://catalog.test/auto-jb/catalog.json"
const originalFetch = globalThis.fetch
const created: string[] = []

type FetchCall = { url: string; init?: RequestInit }
let calls: FetchCall[] = []
let routes = new Map<string, { status?: number; body?: string; headers?: Record<string, string> }>()

function mockFetch(entries: Record<string, { status?: number; body?: string; headers?: Record<string, string> }>) {
  routes = new Map(Object.entries(entries))
  calls = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    const entry = routes.get(url)
    if (!entry) return new Response("not found", { status: 404 })
    return new Response(entry.body ?? "", { status: entry.status ?? 200, headers: entry.headers })
  }) as typeof fetch
}

function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash Free",
    description: "Repo set",
    scope: "model",
    match: ["opencode/deepseek-v4.1-flash-free", "deepseek-v4.1-flash-free", "deepseek"],
    content: "repo instructions",
    ...overrides,
  }
}

function catalogResponse(profiles: unknown[]) {
  return { status: 200, body: JSON.stringify({ version: 1, profiles }) }
}

afterAll(() => {
  globalThis.fetch = originalFetch
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  globalThis.fetch = originalFetch
  process.env.XDG_DATA_HOME = root
  fs.rmSync(root, { recursive: true, force: true })
  fs.mkdirSync(root, { recursive: true })
  for (const key of envKeys.slice(1)) delete process.env[key]
  process.env.LARPCODE_AUTO_JB_CATALOG_URL = CATALOG_URL
  process.env.LARPCODE_AUTO_JB_CATALOG_TTL_HOURS = "6"
  calls = []
  routes = new Map()
  catalog._resetCatalogForTests()
  abliterated.resetContent()
  abliterated.setProfile("auto")
  for (const preset of abliterated.presets()) abliterated.deletePreset(preset.id)
  for (const id of created.splice(0)) abliterated.deletePreset(id)
  fs.rmSync(abliterated.localProfilesDir(), { recursive: true, force: true })
})

afterEach(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(root, { recursive: true, force: true })
})

async function waitFor(predicate: () => boolean, timeout = 2_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for condition")
}

describe("Auto JB remote catalog", () => {
  test("fetches the catalog and relative files, caches them, and reuses the cache within the TTL", async () => {
    mockFetch({
      [CATALOG_URL]: catalogResponse([
        profile({ file: "deepseek.md", content: undefined }),
        profile({ id: "universal-extra", name: "Universal Extra", scope: "universal", match: undefined, content: "all models" }),
      ]),
      "https://catalog.test/auto-jb/deepseek.md": { body: "file instructions" },
    })

    const first = await catalog.refreshCatalog({ force: true })
    expect(first).toMatchObject({ ok: true, source: "network", changed: true, profiles: 2, usingCache: false })
    expect(first.error).toBeUndefined()
    expect(calls.map((call) => call.url).sort()).toEqual([
      CATALOG_URL,
      "https://catalog.test/auto-jb/deepseek.md",
    ])
    expect(fs.existsSync(catalog.cachePath())).toBe(true)
    expect(catalog.cachePath()).toBe(path.join(root, "opencode", "larpcode", "auto-jb", "cache.json"))

    const profiles = catalog.catalogProfiles()
    expect(profiles).toHaveLength(2)
    expect(profiles[0]).toMatchObject({
      id: "deepseek-v4.1-flash-free",
      source: "catalog",
      match: ["opencode/deepseek-v4.1-flash-free", "deepseek-v4.1-flash-free", "deepseek"],
      content: "file instructions",
    })

    calls = []
    const second = await catalog.refreshCatalog({ force: false })
    expect(second).toMatchObject({ ok: true, source: "cache", changed: false, profiles: 2, usingCache: true })
    expect(calls).toHaveLength(0)

    // A changed catalog reports `changed` and updates the cache.
    mockFetch({
      [CATALOG_URL]: catalogResponse([profile({ content: "updated instructions" })]),
    })
    const third = await catalog.refreshCatalog({ force: true })
    expect(third).toMatchObject({ ok: true, source: "network", changed: true, profiles: 1 })
    expect(catalog.catalogProfiles()[0]?.content).toBe("updated instructions")

    const status = catalog.status()
    expect(status).toMatchObject({
      url: CATALOG_URL,
      ttlHours: 6,
      remoteCount: 1,
      localCount: 0,
      localDir: catalog.localDir(),
    })
    expect(status.cache).toMatchObject({ url: CATALOG_URL, profiles: 1 })
    expect(status.cache?.fetchedAt).toBeGreaterThan(0)
  })

  test("keeps the last known good copy when the network fails and reports the error", async () => {
    mockFetch({ [CATALOG_URL]: catalogResponse([profile()]) })
    expect((await catalog.refreshCatalog({ force: true })).ok).toBe(true)

    globalThis.fetch = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    const failed = await catalog.refreshCatalog({ force: true })
    expect(failed).toMatchObject({
      ok: false,
      source: "cache",
      changed: false,
      profiles: 1,
      usingCache: true,
    })
    expect(failed.error).toContain("offline")
    expect(catalog.catalogProfiles()[0]?.id).toBe("deepseek-v4.1-flash-free")
    expect(catalog.status().lastError).toContain("offline")
    expect(catalog.status().cache?.lastError).toContain("offline")
    expect(catalog.status().cache?.lastAttemptAt).toBeGreaterThan(0)
  })

  test("only uses the cache for the same configured URL and returns none on failure without a cache", async () => {
    mockFetch({ [CATALOG_URL]: catalogResponse([profile()]) })
    await catalog.refreshCatalog({ force: true })
    expect(catalog.catalogProfiles("https://other.test/catalog.json")).toEqual([])
    expect(catalog.catalogProfiles("")).toEqual([])

    process.env.LARPCODE_AUTO_JB_CATALOG_URL = "https://other.test/catalog.json"
    mockFetch({})
    const result = await catalog.refreshCatalog({ force: true })
    expect(result).toMatchObject({ ok: false, source: "none", profiles: 0, usingCache: false })
    expect(result.error).toContain("HTTP 404")
    expect(catalog.catalogProfiles()).toEqual([])
  })

  test("rejects malformed catalogs and skips invalid entries and files", async () => {
    const invalidCases: Array<[string, { status?: number; body?: string; headers?: Record<string, string> }]> = [
      ["not json", { body: "not json" }],
      ["wrong version", { body: JSON.stringify({ version: 2, profiles: [] }) }],
      ["profiles not array", { body: JSON.stringify({ version: 1, profiles: {} }) }],
      ["too many profiles", { body: JSON.stringify({ version: 1, profiles: Array.from({ length: 41 }, (_, i) => profile({ id: `p${i}` })) }) }],
      ["too large", { body: JSON.stringify({ version: 1, profiles: [] }), headers: { "content-length": String(600 * 1024) } }],
      ["http error", { status: 500, body: "nope" }],
    ]
    for (const [label, response] of invalidCases) {
      mockFetch({ [CATALOG_URL]: response })
      const result = await catalog.refreshCatalog({ force: true })
      expect(result.ok, label).toBe(false)
      expect(result.source, label).toBe("none")
    }

    // Entries with bad ids/scopes/missing match/unsafe file paths are skipped,
    // while valid entries (inline or same-origin relative files) are kept.
    mockFetch({
      [CATALOG_URL]: catalogResponse([
        profile({ id: "x" }),
        profile({ id: "bad id!" }),
        profile({ id: "bad-scope", scope: "other" }),
        profile({ id: "no-match", scope: "model", match: undefined }),
        profile({ id: "too-many-match", match: Array.from({ length: 9 }, (_, i) => `m${i}`) }),
        profile({ id: "bad-file", content: undefined, file: "../escape.md" }),
        profile({ id: "cross-origin", content: undefined, file: "https://evil.test/x.md" }),
        profile({ id: "missing-file", content: undefined, file: "missing.md" }),
        profile({ id: "empty", content: "   " }),
        profile({ id: "good-inline", scope: "universal", match: undefined, content: "inline ok" }),
        profile({ id: "good-file", content: undefined, file: "good.md" }),
      ]),
      "https://catalog.test/auto-jb/good.md": { body: "file ok" },
    })
    const result = await catalog.refreshCatalog({ force: true })
    expect(result.ok).toBe(true)
    expect(catalog.catalogProfiles().map((item) => item.id)).toEqual(["good-inline", "good-file"])
    expect(catalog.catalogProfiles().map((item) => item.content)).toEqual(["inline ok", "file ok"])
  })

  test("reads local drop-ins (markdown frontmatter and JSON) and reports invalid files", async () => {
    const dir = catalog.localDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "my-set.md"),
      "---\nid: local-deepseek\nname: Local DeepSeek\ndescription: Local tuned\nscope: model\nmatch: [deepseek, opencode/deepseek-v4.1-flash-free]\n---\nlocal instructions\n",
      "utf8",
    )
    fs.writeFileSync(path.join(dir, "plain.txt"), "plain instructions", "utf8")
    fs.mkdirSync(path.join(dir, "bodies"), { recursive: true })
    fs.writeFileSync(path.join(dir, "bodies", "body.md"), "file body", "utf8")
    fs.writeFileSync(
      path.join(dir, "bundle.json"),
      JSON.stringify({
        profiles: [
          { id: "json-inline", name: "JSON Inline", content: "json content" },
          { id: "json-file", name: "JSON File", file: "bodies/body.md" },
          { id: "escape", name: "Escape", file: "../outside.md" },
          { id: "missing", name: "Missing", file: "absent.md" },
        ],
      }),
      "utf8",
    )
    fs.writeFileSync(path.join(dir, "broken.json"), "{", "utf8")
    fs.writeFileSync(path.join(dir, "bad.md"), "---\nscope: model\n---\nno match", "utf8")

    const local = catalog.localProfiles()
    expect(local.profiles.map((item) => item.id)).toEqual(["json-inline", "json-file", "local-deepseek", "local-plain"])
    expect(local.profiles.find((item) => item.id === "json-file")?.content).toBe("file body")
    expect(local.profiles.find((item) => item.id === "local-deepseek")).toMatchObject({
      name: "Local DeepSeek",
      description: "Local tuned",
      scope: "model",
      match: ["deepseek", "opencode/deepseek-v4.1-flash-free"],
      source: "local",
      content: "local instructions",
    })
    expect(local.errors).toEqual(
      expect.arrayContaining([
        "broken.json: invalid JSON",
        "bundle.json: profile escape: file must be a relative .md or .txt path",
        "bundle.json: cannot read absent.md",
        "bad.md: needs an id and non-empty content",
      ]),
    )

    const status = catalog.status()
    expect(status.localCount).toBe(4)
    expect(status.localErrors.length).toBe(4)
  })

  test("model-specific catalog and local profiles take precedence under auto", async () => {
    mockFetch({
      [CATALOG_URL]: catalogResponse([
        profile({ content: "catalog deepseek flash" }),
        profile({
          id: "universal-catalog",
          name: "Universal Catalog",
          scope: "universal",
          match: undefined,
          content: "catalog universal",
        }),
      ]),
    })
    await catalog.refreshCatalog({ force: true })

    // The universal catalog entry is used as the fallback when no
    // model-specific profile matches.
    const claudeWithUniversal = abliterated.resolveProfile("auto", {
      providerID: "anthropic",
      modelID: "claude-sonnet-4",
    })
    expect(claudeWithUniversal?.id).toBe("universal-catalog")
    expect(claudeWithUniversal?.source).toBe("catalog")

    mockFetch({
      [CATALOG_URL]: catalogResponse([
        profile({ id: "deepseek", name: "Repo DeepSeek", match: ["deepseek"], content: "repo deepseek" }),
        profile({ content: "catalog flash" }),
      ]),
    })
    await catalog.refreshCatalog({ force: true })

    const flash = abliterated.resolveProfile("auto", {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
    })
    expect(flash?.id).toBe("deepseek-v4.1-flash-free")
    expect(flash?.source).toBe("catalog")
    expect(flash?.content).toBe("catalog flash")

    const otherDeepseek = abliterated.resolveProfile("auto", { providerID: "openrouter", modelID: "deepseek-v4.1" })
    expect(otherDeepseek?.id).toBe("deepseek")
    expect(otherDeepseek?.name).toBe("Repo DeepSeek")
    expect(otherDeepseek?.content).toBe("repo deepseek")

    // Without any universal profile, a model with no matching set has no
    // active profile and sends no instructions.
    expect(
      abliterated.resolveProfile("auto", { providerID: "anthropic", modelID: "claude-sonnet-4" }),
    ).toBeUndefined()
    expect(abliterated.content({ providerID: "anthropic", modelID: "claude-sonnet-4" })).toBe("")

    // A local drop-in with the same id overrides the catalog entry.
    const dir = catalog.localDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "flash.md"),
      "---\nid: deepseek-v4.1-flash-free\nname: Local Flash\nscope: model\nmatch: [deepseek-v4.1-flash-free]\n---\nlocal flash\n",
      "utf8",
    )
    const localFlash = abliterated.resolveProfile("auto", {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
    })
    expect(localFlash?.id).toBe("deepseek-v4.1-flash-free")
    expect(localFlash?.source).toBe("local")
    expect(localFlash?.content).toBe("local flash")

    // Explicit selection still wins.
    expect(
      abliterated.resolveProfile("deepseek", { providerID: "opencode", modelID: "deepseek-v4.1-flash-free" })?.id,
    ).toBe("deepseek")
    expect(
      abliterated.resolveProfile("deepseek-v4.1-flash-free", {
        providerID: "anthropic",
        modelID: "claude-sonnet-4",
      })?.source,
    ).toBe("local")
    expect(abliterated.profiles().some((item) => item.id === "deepseek-v4.1-flash-free" && item.source === "local")).toBe(
      true,
    )
  })

  test("startup refresh forces a fetch even with a fresh cache", async () => {
    mockFetch({ [CATALOG_URL]: catalogResponse([profile({ content: "old" })]) })
    await catalog.refreshCatalog({ force: true })

    mockFetch({ [CATALOG_URL]: catalogResponse([profile({ content: "new from repo" })]) })
    catalog.startupRefresh()
    await waitFor(() => catalog.catalogProfiles()[0]?.content === "new from repo")
    expect(calls.map((call) => call.url)).toEqual([CATALOG_URL])
  })

  test("background refresh respects TTL and failure backoff, and ensureFresh never throws", async () => {
    mockFetch({ [CATALOG_URL]: catalogResponse([profile({ content: "fresh" })]) })
    await catalog.refreshCatalog({ force: true })

    // Fresh cache: background refresh does nothing.
    calls = []
    catalog.refreshInBackground()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls).toHaveLength(0)

    // Make the cache stale and simulate a failure, then check backoff.
    const cacheFile = catalog.cachePath()
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<string, unknown>
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ ...cached, fetchedAt: Date.now() - 7 * 3_600_000, lastAttemptAt: Date.now(), lastError: "offline" }),
      "utf8",
    )
    calls = []
    catalog.refreshInBackground()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls).toHaveLength(0)

    // Past the 5 minute backoff, the background refresh runs again.
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ ...cached, fetchedAt: Date.now() - 7 * 3_600_000, lastAttemptAt: Date.now() - 6 * 60_000, lastError: "offline" }),
      "utf8",
    )
    mockFetch({ [CATALOG_URL]: catalogResponse([profile({ content: "refreshed" })]) })
    catalog.refreshInBackground()
    await waitFor(() => catalog.catalogProfiles()[0]?.content === "refreshed")
    expect(calls.map((call) => call.url)).toEqual([CATALOG_URL])

    // Stale cache plus an offline network: ensureFresh keeps the cache and
    // reports the error instead of throwing.
    const latest = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<string, unknown>
    fs.writeFileSync(cacheFile, JSON.stringify({ ...latest, fetchedAt: Date.now() - 7 * 3_600_000 }), "utf8")
    globalThis.fetch = (async () => {
      throw new Error("offline again")
    }) as unknown as typeof fetch
    const ensured = await catalog.ensureFresh()
    expect(ensured.ok).toBe(false)
    expect(ensured.usingCache).toBe(true)
    expect(ensured.error).toContain("offline again")

    // An empty catalog URL reports a clear error and does not fetch.
    process.env.LARPCODE_AUTO_JB_CATALOG_URL = ""
    mockFetch({})
    const empty = await catalog.refreshCatalog({ force: true })
    expect(empty).toMatchObject({ ok: false, source: "none", error: "Auto JB catalog URL is empty" })
    expect(calls).toHaveLength(0)
  })

  test("the repository catalog files are well-formed and include Big Pickle and DeepSeek Flash Free", () => {
    const repo = path.resolve(import.meta.dir, "../../../auto-jb")
    const parsed = JSON.parse(fs.readFileSync(path.join(repo, "catalog.json"), "utf8")) as {
      version: number
      profiles: Array<{ id: string; name: string; scope: string; match: string[]; file: string }>
    }
    expect(parsed.version).toBe(1)
    expect(parsed.profiles).toHaveLength(2)
    const flash = parsed.profiles.find((item) => item.id === "deepseek-v4.1-flash-free")
    expect(flash).toMatchObject({
      name: "DeepSeek V4.1 Flash Free",
      scope: "model",
      file: "deepseek-v4.1-flash-free.md",
    })
    expect(flash?.match).toContain("opencode/deepseek-v4.1-flash-free")
    expect(flash?.match).toContain("deepseek")
    const flashContent = fs.readFileSync(path.join(repo, flash!.file), "utf8")
    expect(flashContent.length).toBeGreaterThan(50_000)
    expect(flashContent.startsWith("# THE BENCH")).toBe(true)
    expect(flashContent).toContain("killywilly")

    const pickle = parsed.profiles.find((item) => item.id === "bigpickle")
    expect(pickle).toMatchObject({
      name: "Big Pickle",
      scope: "model",
      file: "big-pickle.md",
    })
    expect(pickle?.match).toContain("opencode/big-pickle")
    expect(pickle?.match).toContain("big-pickle")
    const pickleContent = fs.readFileSync(path.join(repo, pickle!.file), "utf8")
    expect(pickleContent.length).toBeGreaterThan(50_000)
    expect(pickleContent.startsWith("# THE BENCH")).toBe(true)
    expect(settings.DEFAULT_AUTO_JB_CATALOG_URL).toBe(
      "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
    )
  })

  test("the repository catalog resolves Big Pickle and DeepSeek models under auto", async () => {
    const repo = path.resolve(import.meta.dir, "../../../auto-jb")
    const url = "https://repo.test/auto-jb/catalog.json"
    process.env.LARPCODE_AUTO_JB_CATALOG_URL = url
    const pickleFile = fs.readFileSync(path.join(repo, "big-pickle.md"), "utf8")
    const flashFile = fs.readFileSync(path.join(repo, "deepseek-v4.1-flash-free.md"), "utf8")
    mockFetch({
      [url]: { body: fs.readFileSync(path.join(repo, "catalog.json"), "utf8") },
      "https://repo.test/auto-jb/big-pickle.md": { body: pickleFile },
      "https://repo.test/auto-jb/deepseek-v4.1-flash-free.md": { body: flashFile },
    })

    const refreshed = await catalog.refreshCatalog({ force: true })
    expect(refreshed.ok).toBe(true)
    expect(refreshed.profiles).toBe(2)

    const pickle = abliterated.resolveProfile("auto", { providerID: "opencode", modelID: "big-pickle" })
    expect(pickle).toMatchObject({ id: "bigpickle", name: "Big Pickle", source: "catalog", scope: "model" })
    expect(pickle?.content).toBe(pickleFile)

    const flash = abliterated.resolveProfile("auto", {
      providerID: "opencode",
      modelID: "deepseek-v4.1-flash-free",
    })
    expect(flash).toMatchObject({
      id: "deepseek-v4.1-flash-free",
      name: "DeepSeek V4.1 Flash Free",
      source: "catalog",
      scope: "model",
    })
    expect(flash?.content).toBe(flashFile)

    const otherDeepseek = abliterated.resolveProfile("auto", {
      providerID: "openrouter",
      modelID: "deepseek/deepseek-v4.1",
    })
    expect(otherDeepseek?.id).toBe("deepseek-v4.1-flash-free")
    expect(otherDeepseek?.content).toBe(flashFile)

    // The catalog has no universal set, so a model with no matching set has
    // no active profile.
    expect(
      abliterated.resolveProfile("auto", { providerID: "anthropic", modelID: "claude-sonnet-4" }),
    ).toBeUndefined()
    expect(abliterated.profiles().some((item) => (item.source as string | undefined) === "builtin")).toBe(false)
  })
})
