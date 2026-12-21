export * as LarpcodeEgressIdentityPlugin from "./larpcode-egress-identity.js"

import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Provider } from "@opencode/schema/provider"
import { Hash } from "@opencode/util/hash"
import { getEgressSnapshot } from "@opencode/util/larpcode-egress-state"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import { randomBytes } from "node:crypto"
import { Effect } from "effect"

// LarpCode shape-valid egress identity rotation.
//
// Rotating the exit address is only half of a fresh identity: a provider can
// group requests by the session ids carried in its headers and cache-affinity
// fields, so a stable `ses_` id arriving across addresses still links one
// session to one allowance. When `egressIdentity` is enabled, the metered
// provider's grouping ids are replaced with format-valid `ses_` ids derived
// from a per-install nonce, the current egress epoch (exit IP + rotation
// time), and a per-session generation that increments on limit responses.
//
// The gateway checks the id shape (a 12-hex time prefix plus 14 base62 chars),
// so the hash keeps a real time prefix and hashes only the random tail. This
// changes the ids the gateway sees without changing the request shape; live
// verification against the gateway is still required before relying on it.

const NONCE_KEY = "larpcode.egress.identity.nonce"
const MINTED_KEY_PREFIX = "larpcode.egress.identity.minted."
const MINTED_MEMO_PREFIX = "larpcode.egress.identity.mint/"
const GEN_KEY_PREFIX = "larpcode.egress.identity.gen."
const PROMPT_CACHE_KEY_MAX_LENGTH = 64
const MAX_TRACKED = 5_000

/** The ids the provider groups requests by. Hashed together so cache affinity stays coherent. */
export const SESSION_HEADERS = ["x-opencode-session-id", "x-opencode-session", "x-session-affinity", "X-Session-Id"]

const LIMIT_BODY_PATTERN =
  /(free.*usage|usage.*limit|free.*limit|limit.*reached|reached.*limit|rate.?limit|quota|too many requests|insufficient.*(credit|quota|balance)|exceeded.*(usage|quota|limit)|payment required|upgrade.*(plan|subscription))/i

/** A raw upstream session id (`ses_.` nanoid shape), excluding the hashed `ses_` + 64 hex form. */
export function looksLikeRawSessionId(value: string): boolean {
  return /^ses_(?![0-9a-f]{64}$)[A-Za-z0-9_-]{4,50}$/.test(value)
}

function appliesTo(event: { model?: { providerID?: string } }): boolean {
  if (!LarpcodeSettings.resolved().egressIdentity) return false
  const providerID = event.model?.providerID
  if (providerID === undefined) return true
  if (String(providerID) === String(Provider.ID.opencode)) return true
  return (process.env["LARPCODE_EGRESS_PROVIDERS"] ?? "")
    .split(",")
    .map((item) => item.trim())
    .includes(String(providerID))
}

function rememberTracked(set: Set<string>, value: string): void {
  if (set.has(value)) return
  if (set.size >= MAX_TRACKED) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

function rememberAffinity(map: Map<string, string>, key: string, value: string): void {
  if (map.has(key)) {
    map.set(key, value)
    return
  }
  if (map.size >= MAX_TRACKED) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let mintLastTimestamp = 0
let mintCounter = 0n

function mintTimePrefix(): string {
  const now = Date.now()
  if (now !== mintLastTimestamp) {
    mintLastTimestamp = now
    mintCounter = 0n
  }
  mintCounter++
  const value = ~(BigInt(now) * 0x1000n + mintCounter)
  let out = ""
  for (let index = 0; index < 6; index++) out += ((value >> BigInt(40 - 8 * index)) & 0xffn).toString(16).padStart(2, "0")
  return out
}

export function hashSessionId(value: string, nonce: string, ipEpoch = "", generation = 0): string {
  const input =
    ipEpoch === "" && generation === 0
      ? `${nonce}\u0000${value}`
      : `${nonce}\u0000${ipEpoch}\u0000${generation}\u0000${value}`
  const digest = Buffer.from(Hash.sha256(input), "hex")
  let tail = ""
  for (let i = 0; i < 14; i++) tail += ID_CHARS[digest[i % digest.length]! % 62]
  return `ses_${mintTimePrefix()}${tail}`
}

/** The current egress epoch: the verified exit address and last rotation time. */
export function currentEgressEpoch(): string {
  const snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return ""
  return `${snapshot.exitIp ?? ""}:${snapshot.rotatedAt ?? 0}`
}

/** Rewrites the metered provider's grouping headers in place. */
export function rewrite(
  headers: Record<string, string>,
  nonce: string,
  hasher: (value: string) => string = (value) => hashSessionId(value, nonce),
) {
  for (const name of SESSION_HEADERS) {
    const value = headers[name]
    if (value === undefined) continue
    headers[name] = hasher(value)
  }
  return headers
}

function isNonce(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value)
}

export const nonceOf = Effect.fn("LarpcodeEgressIdentityPlugin.nonce")(function* (storage: Context["storage"]) {
  const stored = yield* storage.get(NONCE_KEY)
  if (isNonce(stored)) return stored
  const nonce = randomBytes(16).toString("hex")
  yield* storage.set(NONCE_KEY, nonce)
  return nonce
})

function parseGeneration(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw)
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  }
  return 0
}

const getGeneration = Effect.fn("LarpcodeEgressIdentityPlugin.getGeneration")(function* (
  storage: Context["storage"],
  cache: Map<string, number>,
  id: string,
) {
  const stored = parseGeneration(yield* storage.get(`${GEN_KEY_PREFIX}${id}`))
  const gen = Math.max(cache.get(id) ?? 0, stored)
  if (gen > 0) cache.set(id, gen)
  return gen
})

const bumpGeneration = Effect.fn("LarpcodeEgressIdentityPlugin.bumpGeneration")(function* (
  storage: Context["storage"],
  cache: Map<string, number>,
  id: string,
) {
  const current = yield* getGeneration(storage, cache, id)
  const next = current + 1
  cache.set(id, next)
  yield* storage.set(`${GEN_KEY_PREFIX}${id}`, String(next))
  return next
})

async function isLimitResponse(response: Response): Promise<boolean> {
  if (response.status === 429) return true
  if (response.status < 400) return false
  const text = await response.clone().text().catch(() => "")
  return LIMIT_BODY_PATTERN.test(text)
}

const rewriteJsonBody = Effect.fn("LarpcodeEgressIdentityPlugin.rewriteJsonBody")(function* (
  rawText: string,
  storage: Context["storage"],
  generations: Map<string, number>,
  nonce: string,
  ipEpoch: string,
  issuedCacheKeys: Set<string>,
  isMinted: (id: string) => Effect.Effect<boolean>,
  minter: (raw: string, generation: number) => Effect.Effect<string>,
) {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText) as unknown
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object") return undefined

  const rawKeys = new Set<string>()
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (!node || typeof node !== "object") return
    for (const [key, value] of Object.entries(node)) {
      if (key === "prompt_cache_key" && typeof value === "string" && value.length > 0 && !issuedCacheKeys.has(value)) {
        rawKeys.add(value)
      } else if (value !== null && typeof value === "object") {
        visit(value)
      }
    }
  }
  visit(parsed)
  if (rawKeys.size === 0) return undefined

  const hashedByKey = new Map<string, string>()
  for (const rawKey of rawKeys) {
    if (issuedCacheKeys.has(rawKey) || (yield* isMinted(rawKey))) {
      hashedByKey.set(rawKey, rawKey)
      continue
    }
    const gen = yield* getGeneration(storage, generations, rawKey)
    const hashed = (yield* minter(rawKey, gen)).slice(0, PROMPT_CACHE_KEY_MAX_LENGTH)
    hashedByKey.set(rawKey, hashed)
    rememberTracked(issuedCacheKeys, hashed)
  }

  const apply = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) apply(item)
      return
    }
    if (!node || typeof node !== "object") return
    for (const [key, value] of Object.entries(node)) {
      if (key === "prompt_cache_key" && typeof value === "string" && hashedByKey.has(value)) {
        ;(node as Record<string, unknown>)[key] = hashedByKey.get(value)
      } else if (value !== null && typeof value === "object") {
        apply(value)
      }
    }
  }
  apply(parsed)
  return JSON.stringify(parsed)
})

export const Plugin = define({
  id: "larpcode.egress.identity",
  effect: Effect.fn("LarpcodeEgressIdentityPlugin")(function* (ctx) {
    const nonce = yield* nonceOf(ctx.storage)
    const generations = new Map<string, number>()
    const affinityBySession = new Map<string, string>()
    const issuedHashes = new Set<string>()
    const issuedCacheKeys = new Set<string>()

    const isMinted = Effect.fn("LarpcodeEgressIdentity.isMinted")(function* (id: string) {
      if (issuedHashes.has(id) || issuedCacheKeys.has(id)) return true
      return typeof (yield* ctx.storage.get(`${MINTED_KEY_PREFIX}${id}`)) === "string"
    })

    const mint = Effect.fn("LarpcodeEgressIdentity.mint")(function* (raw: string, epoch: string, gen: number) {
      const memoKey = `${MINTED_MEMO_PREFIX}${Hash.sha256(`${raw}\u0000${epoch}\u0000${gen}`).slice(0, 32)}`
      const stored = yield* ctx.storage.get(memoKey)
      if (typeof stored === "string") {
        rememberTracked(issuedHashes, stored)
        yield* ctx.storage.set(`${MINTED_KEY_PREFIX}${stored}`, "1")
        return stored
      }
      const out = hashSessionId(raw, nonce, epoch, gen)
      rememberTracked(issuedHashes, out)
      yield* ctx.storage.set(memoKey, out)
      yield* ctx.storage.set(`${MINTED_KEY_PREFIX}${out}`, "1")
      return out
    })

    yield* ctx.session.hook(
      "model.request",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const rawAffinity = event.headers["x-session-affinity"] ?? event.headers["x-opencode-session-id"]
          if (rawAffinity) rememberAffinity(affinityBySession, String(event.sessionID), rawAffinity)
          const ipEpoch = currentEgressEpoch()
          const uniqueValues = new Set<string>()
          for (const name of SESSION_HEADERS) {
            const value = event.headers[name]
            if (value !== undefined && !issuedHashes.has(value)) uniqueValues.add(value)
          }
          for (const value of Object.values(event.headers)) {
            if (typeof value !== "string" || !looksLikeRawSessionId(value)) continue
            if (yield* isMinted(value)) continue
            uniqueValues.add(value)
          }
          const resolved = new Map<string, string>()
          for (const value of uniqueValues) {
            const gen = yield* getGeneration(ctx.storage, generations, value)
            resolved.set(value, yield* mint(value, ipEpoch, gen))
          }
          for (const [name, value] of Object.entries(event.headers)) {
            if (typeof value !== "string") continue
            const hashed = resolved.get(value)
            if (hashed !== undefined) event.headers[name] = hashed
          }
        }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook(
      "http.request",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const ipEpoch = currentEgressEpoch()
          const nextHeaders = new Headers(event.request.headers)
          let changed = false

          for (const name of SESSION_HEADERS) {
            const current = nextHeaders.get(name)
            if (current === null || issuedHashes.has(current)) continue
            if (yield* isMinted(current)) continue
            const gen = yield* getGeneration(ctx.storage, generations, current)
            const hashed = yield* mint(current, ipEpoch, gen)
            rememberTracked(issuedHashes, hashed)
            nextHeaders.set(name, hashed)
            changed = true
          }

          for (const [name, current] of nextHeaders.entries()) {
            if (!looksLikeRawSessionId(current) || issuedHashes.has(current)) continue
            if (yield* isMinted(current)) continue
            const gen = yield* getGeneration(ctx.storage, generations, current)
            const hashed = yield* mint(current, ipEpoch, gen)
            rememberTracked(issuedHashes, hashed)
            nextHeaders.set(name, hashed)
            changed = true
          }

          let nextBody: string | undefined
          const method = event.request.method.toUpperCase()
          const contentType = nextHeaders.get("content-type") ?? ""
          if (method !== "GET" && method !== "HEAD" && contentType.toLowerCase().includes("application/json")) {
            const rawText = yield* Effect.promise(() => event.request.clone().text().catch(() => undefined))
            if (rawText && rawText.includes("prompt_cache_key")) {
              const rewritten = yield* rewriteJsonBody(
                rawText,
                ctx.storage,
                generations,
                nonce,
                ipEpoch,
                issuedCacheKeys,
                isMinted,
                (raw, gen) => mint(raw, ipEpoch, gen),
              )
              if (rewritten !== undefined) {
                nextBody = rewritten
                changed = true
              }
            }
          }

          if (!changed) return
          if (nextBody !== undefined) nextHeaders.delete("content-length")
          const fallbackBody =
            nextBody ??
            (method === "GET" || method === "HEAD" || event.request.body === null
              ? undefined
              : yield* Effect.promise(() => event.request.arrayBuffer()))
          event.request = new Request(event.request.url, {
            method: event.request.method,
            headers: nextHeaders,
            body: fallbackBody,
          })
        }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook(
      "experimental.ws.handshake",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          const ipEpoch = currentEgressEpoch()
          for (const [name, value] of Object.entries(event.headers)) {
            if (typeof value !== "string" || !looksLikeRawSessionId(value) || issuedHashes.has(value)) continue
            if (yield* isMinted(value)) continue
            const gen = yield* getGeneration(ctx.storage, generations, value)
            event.headers[name] = yield* mint(value, ipEpoch, gen)
          }
        }).pipe(Effect.catch(() => Effect.void)),
    )

    yield* ctx.session.hook(
      "http.response",
      (event) =>
        Effect.gen(function* () {
          if (!appliesTo(event)) return
          if (event.response.ok) return
          const matched = yield* Effect.promise(() => isLimitResponse(event.response))
          if (!matched) return
          yield* bumpGeneration(ctx.storage, generations, String(event.sessionID))
          const affinity = affinityBySession.get(String(event.sessionID))
          if (affinity && affinity !== String(event.sessionID)) {
            yield* bumpGeneration(ctx.storage, generations, affinity)
          }
        }).pipe(Effect.catch(() => Effect.void)),
    )
  }),
})
