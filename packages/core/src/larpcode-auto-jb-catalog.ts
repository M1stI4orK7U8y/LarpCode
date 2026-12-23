export * as LarpcodeAutoJbCatalog from "./larpcode-auto-jb-catalog.js"

import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { larpcodeDataDir } from "@opencode/util/larpcode-egress-state"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"

// Remote + local Auto JB catalog.
//
// The catalog lets a repository own model-specific Auto JB instruction sets
// without shipping a new LarpCode build: `catalog.json` lists profiles and
// points at markdown/text files next to it, and LarpCode refreshes it on a TTL,
// keeps the last known good copy for offline use, and also reads drop-in files
// from `<data>/opencode/larpcode/auto-jb/local/`.
//
// Limits are deliberately generous for instruction sets but strict about
// shape and size so a malformed or hostile catalog can never inject an
// unbounded payload.

export type CatalogSource = "catalog" | "local"

export type CatalogProfile = {
  id: string
  name: string
  description: string
  scope: "universal" | "model"
  match?: string[]
  content: string
  source: CatalogSource
  file?: string
}

type StoredProfile = {
  id: string
  name: string
  description: string
  scope: "universal" | "model"
  match?: string[]
  content: string
  file?: string
}

type Cache = {
  version: 1
  url: string
  fetchedAt: number
  profiles: StoredProfile[]
  lastAttemptAt?: number
  lastError?: string
}

export type CatalogStatus = {
  url: string
  ttlHours: number
  localDir: string
  remoteCount: number
  localCount: number
  localErrors: string[]
  cache?: {
    fetchedAt: number
    ageMs: number
    url: string
    profiles: number
    lastAttemptAt?: number
    lastError?: string
  }
  lastError?: string
}

export type CatalogRefreshResult = {
  ok: boolean
  source: "network" | "cache" | "none"
  changed: boolean
  profiles: number
  usingCache: boolean
  error?: string
  status: CatalogStatus
}

// Keep in sync with larpcode-abliterated.ts (both guard the same sidecar body
// limit after JSON escaping).
const MAX_CONTENT = 750_000
const MAX_PROFILES = 40
const MAX_LOCAL_FILES = 40
const MAX_NAME = 80
const MAX_DESCRIPTION = 300
const MAX_MATCH_TOKENS = 8
const MAX_TOKEN = 100
const MAX_CATALOG_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 2_000_000
const FETCH_TIMEOUT_MS = 10_000

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/
const CONTENT_FILE_EXT = /\.(?:md|txt)$/i
// After a failed refresh, wait before retrying from request hooks so an offline
// machine does not hammer the catalog host on every request.
const RETRY_AFTER_FAILURE_MS = 5 * 60_000

let lastAttempt: { url: string; at: number; error?: string } | undefined
let inflight: Promise<CatalogRefreshResult> | undefined

/** Test seam: clear in-memory refresh state. */
export function _resetCatalogForTests(): void {
  lastAttempt = undefined
  inflight = undefined
}

export function cachePath(): string {
  return path.join(larpcodeDataDir(), "auto-jb", "cache.json")
}

export function localDir(): string {
  return path.join(larpcodeDataDir(), "auto-jb", "local")
}

function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  fs.writeFileSync(temp, data, { encoding: "utf8", mode: 0o600 })
  fs.renameSync(temp, file)
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    /* best effort on platforms without POSIX modes */
  }
}

function asString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  return trimmed
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const id = value.trim().toLowerCase()
  return ID_PATTERN.test(id) ? id : undefined
}

function normalizeMatch(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  let raw: unknown[]
  if (Array.isArray(value)) raw = value
  else if (typeof value === "string")
    raw = value
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map((item) => item.trim().replace(/^["']|["']$/g, ""))
  else return undefined
  const tokens: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") return undefined
    const token = item.trim().toLowerCase()
    if (!token || token.length > MAX_TOKEN) return undefined
    if (!tokens.includes(token)) tokens.push(token)
  }
  if (tokens.length === 0 || tokens.length > MAX_MATCH_TOKENS) return undefined
  return tokens
}

function normalizeProfileBase(raw: unknown, source: CatalogSource): StoredProfile | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "profile must be an object"
  const value = raw as Record<string, unknown>
  const id = normalizeId(value.id)
  if (!id) return "profile id must be lowercase letters, digits, '.', '_' or '-' (2-64 chars)"
  const name = asString(value.name, MAX_NAME)
  if (!name) return `profile ${id}: name is required (1-${MAX_NAME} chars)`
  const description = typeof value.description === "string" ? value.description.trim() : ""
  if (description.length > MAX_DESCRIPTION) return `profile ${id}: description exceeds ${MAX_DESCRIPTION} characters`
  const scopeRaw = value.scope === undefined ? "universal" : value.scope
  if (scopeRaw !== "universal" && scopeRaw !== "model") return `profile ${id}: scope must be universal or model`
  const match = normalizeMatch(value.match)
  if (scopeRaw === "model" && !match) return `profile ${id}: model profiles need 1-${MAX_MATCH_TOKENS} match tokens`
  const content = typeof value.content === "string" ? value.content : undefined
  if (content !== undefined && content.length > MAX_CONTENT) return `profile ${id}: content exceeds ${MAX_CONTENT} characters`
  const file = typeof value.file === "string" ? value.file.trim() : undefined
  if (file !== undefined && !safeRelativePath(file)) return `profile ${id}: file must be a relative .md or .txt path`
  if (file !== undefined && !CONTENT_FILE_EXT.test(file)) return `profile ${id}: file must be a .md or .txt path`
  if (content === undefined && file === undefined) return `profile ${id}: content or file is required`
  return {
    id,
    name,
    description: description || (source === "local" ? "Local drop-in instruction set." : "Catalog instruction set."),
    scope: scopeRaw,
    ...(scopeRaw === "model" && match ? { match } : {}),
    content: content ?? "",
    ...(file ? { file } : {}),
  }
}

function safeRelativePath(value: string): boolean {
  if (!value || value.length > 200) return false
  if (value.startsWith("/") || value.startsWith("\\")) return false
  if (/^[a-z]:/i.test(value)) return false
  if (value.includes("\\") || value.includes("://") || value.includes("\u0000")) return false
  const parts = value.split("/")
  if (parts.some((part) => !part || part === "." || part === "..")) return false
  return true
}

async function fetchText(url: string, maxBytes: number): Promise<string> {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: "application/json, text/plain, text/markdown, */*" },
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const length = Number(response.headers.get("content-length") ?? "")
  if (Number.isFinite(length) && length > maxBytes) throw new Error(`response exceeds ${maxBytes} bytes`)
  const text = await response.text()
  if (text.length > maxBytes) throw new Error(`response exceeds ${maxBytes} bytes`)
  return text
}

async function fetchRemoteCatalog(url: string): Promise<StoredProfile[]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await fetchText(url, MAX_CATALOG_BYTES)) as unknown
  } catch (cause) {
    throw new Error(`catalog fetch failed: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("catalog must be a JSON object")
  const root = parsed as Record<string, unknown>
  if (root.version !== undefined && root.version !== 1) throw new Error("catalog version must be 1")
  if (!Array.isArray(root.profiles)) throw new Error("catalog.profiles must be an array")
  if (root.profiles.length > MAX_PROFILES) throw new Error(`catalog exceeds ${MAX_PROFILES} profiles`)

  const seen = new Set<string>()
  const out: StoredProfile[] = []
  let totalBytes = 0
  for (const raw of root.profiles) {
    const base = normalizeProfileBase(raw, "catalog")
    if (typeof base === "string") continue
    if (seen.has(base.id)) continue
    seen.add(base.id)
    let content = base.content
    if (!content && base.file) {
      let fileUrl: URL
      try {
        fileUrl = new URL(base.file, url)
      } catch {
        continue
      }
      if (fileUrl.protocol !== "http:" && fileUrl.protocol !== "https:") continue
      if (fileUrl.origin !== new URL(url).origin) continue
      try {
        content = await fetchText(fileUrl.toString(), MAX_CONTENT)
      } catch {
        continue
      }
    }
    if (!content || !content.trim()) continue
    totalBytes += content.length
    if (totalBytes > MAX_TOTAL_BYTES) throw new Error(`catalog content exceeds ${MAX_TOTAL_BYTES} bytes`)
    out.push({ ...base, content })
    if (out.length >= MAX_PROFILES) break
  }
  return out
}

function readCache(): Cache | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(cachePath(), "utf8")) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const raw = value as Record<string, unknown>
    if (raw.version !== 1 || typeof raw.url !== "string" || typeof raw.fetchedAt !== "number") return undefined
    if (!Array.isArray(raw.profiles)) return undefined
    const profiles: StoredProfile[] = []
    for (const item of raw.profiles) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue
      const entry = item as Record<string, unknown>
      const id = normalizeId(entry.id)
      const name = asString(entry.name, MAX_NAME)
      if (!id || !name || typeof entry.content !== "string") continue
      const scope = entry.scope === "model" ? "model" : "universal"
      const match = scope === "model" ? normalizeMatch(entry.match) : undefined
      if (scope === "model" && !match) continue
      profiles.push({
        id,
        name,
        description: typeof entry.description === "string" ? entry.description.slice(0, MAX_DESCRIPTION) : "",
        scope,
        ...(match ? { match } : {}),
        content: entry.content,
      })
    }
    return {
      version: 1,
      url: raw.url,
      fetchedAt: raw.fetchedAt,
      profiles,
      ...(typeof raw.lastAttemptAt === "number" ? { lastAttemptAt: raw.lastAttemptAt } : {}),
      ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
    }
  } catch {
    return undefined
  }
}

function writeCache(cache: Cache): void {
  writeAtomic(cachePath(), JSON.stringify(cache))
}

/** Last-known-good remote profiles for the configured catalog URL. */
export function catalogProfiles(url: string = LarpcodeSettings.resolved().autoJbCatalogUrl): CatalogProfile[] {
  if (!url) return []
  const cache = readCache()
  if (!cache || cache.url !== url) return []
  return cache.profiles.map((profile) => ({
    ...profile,
    ...(profile.match ? { match: [...profile.match] } : {}),
    source: "catalog" as const,
  }))
}

function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
  return cleaned.slice(0, 48) || "profile"
}

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } | undefined {
  const normalized = text.replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) return undefined
  const end = normalized.indexOf("\n---", 4)
  if (end === -1) return undefined
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n/, "")
  const meta: Record<string, string> = {}
  for (const line of header.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!match) continue
    meta[match[1]!.toLowerCase()] = match[2]!.trim().replace(/^["']|["']$/g, "")
  }
  return { meta, body }
}

function localFileProfile(file: string, text: string): StoredProfile | undefined {
  const front = parseFrontmatter(text)
  const stem = path.basename(file).replace(/\.[^.]+$/, "")
  const derivedId = normalizeId(`local-${slug(stem)}`)
  const id = front?.meta.id ? normalizeId(front.meta.id) : derivedId
  const name = front?.meta.name || stem
  const description = front?.meta.description
  const scope = front?.meta.scope === "model" ? "model" : "universal"
  const match = front?.meta.match !== undefined ? normalizeMatch(front.meta.match) : undefined
  const content = (front ? front.body : text).trim()
  if (!id || !content) return undefined
  const raw: Record<string, unknown> = { id, name, description, scope, match, content }
  const base = normalizeProfileBase(raw, "local")
  return typeof base === "string" ? undefined : base
}

function localJsonProfiles(file: string, text: string, errors: string[]): StoredProfile[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    errors.push(`${file}: invalid JSON`)
    return []
  }
  const rawProfiles =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray((parsed as { profiles?: unknown }).profiles)
      ? ((parsed as { profiles: unknown[] }).profiles)
      : [parsed]
  const out: StoredProfile[] = []
  for (const raw of rawProfiles) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`${file}: profile must be an object`)
      continue
    }
    const value = raw as Record<string, unknown>
    const stem = path.basename(file).replace(/\.[^.]+$/, "")
    const fallbackId = normalizeId(`local-${slug(stem)}`)
    const candidate = {
      ...value,
      id: value.id ?? fallbackId,
      name: value.name ?? stem,
      description: value.description ?? "Local drop-in instruction set.",
    }
    const base = normalizeProfileBase(candidate, "local")
    if (typeof base === "string") {
      errors.push(`${file}: ${base}`)
      continue
    }
    let content = base.content
    if (!content && base.file) {
      const target = path.resolve(localDir(), base.file)
      const root = path.resolve(localDir())
      if (!target.startsWith(root + path.sep)) {
        errors.push(`${file}: file escapes the local directory`)
        continue
      }
      try {
        content = fs.readFileSync(target, "utf8")
      } catch {
        errors.push(`${file}: cannot read ${base.file}`)
        continue
      }
      if (content.length > MAX_CONTENT) {
        errors.push(`${file}: content exceeds ${MAX_CONTENT} characters`)
        continue
      }
    }
    if (!content || !content.trim()) continue
    out.push({ ...base, content })
  }
  return out
}

/** Drop-in profiles from `<data>/opencode/larpcode/auto-jb/local/`. */
export function localProfiles(): { profiles: CatalogProfile[]; errors: string[] } {
  const dir = localDir()
  const errors: string[] = []
  const profiles: CatalogProfile[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return { profiles, errors }
  }
  const files = entries
    .filter((entry) => entry.isFile() && /\.(?:json|md|txt)$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .slice(0, MAX_LOCAL_FILES)
  const seen = new Set<string>()
  for (const name of files) {
    let text: string
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8")
    } catch {
      errors.push(`${name}: cannot read file`)
      continue
    }
    const parsed = /\.json$/i.test(name) ? localJsonProfiles(name, text, errors) : []
    if (!/\.json$/i.test(name)) {
      const profile = localFileProfile(name, text)
      if (profile) parsed.push(profile)
      else errors.push(`${name}: needs an id and non-empty content`)
    }
    for (const profile of parsed) {
      if (seen.has(profile.id)) {
        errors.push(`${name}: duplicate profile id ${profile.id}`)
        continue
      }
      seen.add(profile.id)
      profiles.push({ ...profile, source: "local" })
    }
  }
  return { profiles, errors }
}

export function status(now = Date.now()): CatalogStatus {
  const settings = LarpcodeSettings.resolved()
  const url = settings.autoJbCatalogUrl
  const cache = readCache()
  const local = localProfiles()
  const matching = cache && cache.url === url && url ? cache : undefined
  const remoteCount = catalogProfiles(url).length
  const lastError =
    (lastAttempt && lastAttempt.url === url ? lastAttempt.error : undefined) ??
    (matching?.lastError || undefined)
  return {
    url,
    ttlHours: settings.autoJbCatalogTtlHours,
    localDir: localDir(),
    remoteCount,
    localCount: local.profiles.length,
    localErrors: local.errors,
    ...(matching
      ? {
          cache: {
            fetchedAt: matching.fetchedAt,
            ageMs: Math.max(0, now - matching.fetchedAt),
            url: matching.url,
            profiles: matching.profiles.length,
            ...(matching.lastAttemptAt !== undefined ? { lastAttemptAt: matching.lastAttemptAt } : {}),
            ...(matching.lastError ? { lastError: matching.lastError } : {}),
          },
        }
      : {}),
    ...(lastError ? { lastError } : {}),
  }
}

async function runRefresh(url: string, force: boolean): Promise<CatalogRefreshResult> {
  const settings = LarpcodeSettings.resolved()
  const ttlMs = settings.autoJbCatalogTtlHours * 3_600_000
  const cache = readCache()
  const usable = cache && cache.url === url ? cache : undefined
  const fresh = usable !== undefined && Date.now() - usable.fetchedAt < ttlMs
  if (!force && fresh) {
    return {
      ok: true,
      source: "cache",
      changed: false,
      profiles: usable.profiles.length,
      usingCache: true,
      status: status(),
    }
  }
  if (!url) {
    const error = "Auto JB catalog URL is empty"
    return {
      ok: false,
      source: "none",
      changed: false,
      profiles: 0,
      usingCache: false,
      error,
      status: status(),
    }
  }
  try {
    const profiles = await fetchRemoteCatalog(url)
    const changed = JSON.stringify(profiles) !== JSON.stringify(usable?.profiles ?? [])
    const now = Date.now()
    writeCache({
      version: 1,
      url,
      fetchedAt: now,
      profiles,
      lastAttemptAt: now,
    })
    lastAttempt = { url, at: now }
    return {
      ok: true,
      source: "network",
      changed,
      profiles: profiles.length,
      usingCache: false,
      status: status(now),
    }
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)
    const now = Date.now()
    lastAttempt = { url, at: now, error }
    if (usable) {
      try {
        writeCache({ ...usable, lastAttemptAt: now, lastError: error })
      } catch {
        /* best effort */
      }
    }
    return {
      ok: false,
      source: usable ? "cache" : "none",
      changed: false,
      profiles: usable?.profiles.length ?? 0,
      usingCache: Boolean(usable),
      error,
      status: status(now),
    }
  }
}

/**
 * Fetch the configured catalog when the cache is missing/stale (or always when
 * `force` is set). Concurrent callers share one request. Failures keep the last
 * known good cache and report the error.
 */
export function refreshCatalog(options: { force?: boolean } = {}): Promise<CatalogRefreshResult> {
  const url = LarpcodeSettings.resolved().autoJbCatalogUrl
  if (inflight) return inflight
  const run = runRefresh(url, options.force === true).finally(() => {
    if (inflight === run) inflight = undefined
  })
  inflight = run
  return run
}

/** Refresh only when stale; never throws. */
export async function ensureFresh(): Promise<CatalogRefreshResult> {
  try {
    return await refreshCatalog({ force: false })
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause)
    return {
      ok: false,
      source: "none",
      changed: false,
      profiles: 0,
      usingCache: false,
      error,
      status: status(),
    }
  }
}

/** Fire-and-forget refresh for request hooks; returns immediately. */
export function refreshInBackground(): void {
  const settings = LarpcodeSettings.resolved()
  const url = settings.autoJbCatalogUrl
  if (!url) return
  if (inflight) return
  const now = Date.now()
  const cache = readCache()
  const matching = cache && cache.url === url ? cache : undefined
  const fresh = matching !== undefined && now - matching.fetchedAt < settings.autoJbCatalogTtlHours * 3_600_000
  const recentFailure =
    (matching?.lastError !== undefined &&
      matching.lastAttemptAt !== undefined &&
      now - matching.lastAttemptAt < RETRY_AFTER_FAILURE_MS) ||
    (lastAttempt?.url === url &&
      lastAttempt.error !== undefined &&
      now - lastAttempt.at < RETRY_AFTER_FAILURE_MS)
  if (recentFailure) return
  if (fresh) return
  void refreshCatalog({ force: false }).catch(() => undefined)
}

/**
 * Force a catalog refresh when a server process starts so repository updates
 * and new jailbreak sets land on the next launch instead of waiting for the
 * cache TTL. Failures keep the last known good copy for offline use.
 */
export function startupRefresh(): void {
  if (inflight) return
  if (!LarpcodeSettings.resolved().autoJbCatalogUrl) return
  void refreshCatalog({ force: true }).catch(() => undefined)
}
