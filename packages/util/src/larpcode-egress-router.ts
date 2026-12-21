import { AsyncLocalStorage } from "node:async_hooks"
import { findImpersonate } from "./larpcode-dependencies.js"
import { impersonateFetch } from "./larpcode-impersonate-fetch.js"
import {
  EgressNotReadyError,
  getEgressSnapshot,
  logEgressDecision,
  rawFetch,
  safeEndpoint,
  setEgressSnapshot,
  setRawFetch,
  type EgressMode,
  type EgressSnapshot,
  type RouteDecision,
  type RouteReason,
} from "./larpcode-egress-state.js"

// One route module for every LarpCode request. The model/provider path, the
// CLI/server global fetch wrapper, curl-impersonate, and clients that apply the
// server descriptor all make their decision here. Nothing else proxies traffic.

export type RouteTarget = string | URL | Request

export type DecidedRoute = RouteDecision & {
  readonly host: string
  readonly needsTunnel: boolean
}

/** The transport that actually carried (or failed to carry) a routed request. */
export type RouteTransport = "native" | "curl-impersonate" | "custom" | "unknown"
export type BaseRouteTransport = Exclude<RouteTransport, "curl-impersonate">
export type RouteInfo = { readonly transport: RouteTransport }
export type RouteObserver = (decision: DecidedRoute, info?: RouteInfo) => void

const routing = new AsyncLocalStorage<boolean>()

function parseTarget(input: RouteTarget): { url: URL; host: string; port: string } | undefined {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw)
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "")
    return { url, host, port: url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "") }
  } catch {
    return undefined
  }
}

export function normalizeHost(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "")
}

export function isOpencodeHost(hostname: string): boolean {
  const host = normalizeHost(hostname)
  return host === "opencode.ai" || host.endsWith(".opencode.ai")
}

function ipv4Parts(host: string): number[] | undefined {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return undefined
  const parts = host.split(".").map(Number)
  if (parts.some((part) => part < 0 || part > 255)) return undefined
  return parts
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (host === "::1" || host === "0:0:0:0:0:0:0:1" || host === "::") return true
  const v4 = ipv4Parts(host)
  if (v4) {
    if (v4[0] === 127) return true
    if (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 0) return true
  }
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (mapped) return isLoopbackHost(mapped[1]!)
  return false
}

function isPrivateHost(host: string): boolean {
  if (host === "local" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return true
  if (host.endsWith(".home.arpa")) return true
  if (host === "fc00::" || host === "fd00::") return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(host)
  if (mapped) return isPrivateHost(mapped[1]!)
  const v4 = ipv4Parts(host)
  if (!v4) return false
  if (v4[0] === 10) return true
  if (v4[0] === 172 && v4[1]! >= 16 && v4[1]! <= 31) return true
  if (v4[0] === 192 && v4[1] === 168) return true
  if (v4[0] === 169 && v4[1] === 254) return true
  if (v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127) return true
  if (v4[0] === 198 && (v4[1] === 18 || v4[1] === 19)) return true
  return false
}

function matchHostEntry(entry: string, host: string, targetPort: string): boolean {
  let value = entry.trim().toLowerCase()
  if (!value) return false
  if (value === "*") return true
  if (value.includes("://")) {
    try {
      const url = new URL(value)
      value = url.hostname + (url.port ? `:${url.port}` : "")
    } catch {
      /* omit scheme parse failure -> literal */
    }
  }
  let entryPort: string | undefined
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end !== -1) {
      if (value[end + 1] === ":") entryPort = value.slice(end + 2)
      value = value.slice(0, end + 1)
    }
  } else {
    const colon = value.lastIndexOf(":")
    if (colon > 0 && value.indexOf(":") === colon) {
      entryPort = value.slice(colon + 1)
      value = value.slice(0, colon)
    }
  }
  const entryHost = normalizeHost(value)
  if (entryPort && entryPort !== targetPort) return false
  if (entryHost.startsWith(".")) {
    const bare = entryHost.slice(1)
    return host === bare || host.endsWith(entryHost)
  }
  if (entryHost.includes("/")) {
    const [base, bitsRaw] = entryHost.split("/")
    const baseParts = ipv4Parts(base ?? "")
    const targetParts = ipv4Parts(host)
    const bits = Number(bitsRaw)
    if (!baseParts || !targetParts || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
    const a = ((baseParts[0]! << 24) | (baseParts[1]! << 16) | (baseParts[2]! << 8) | baseParts[3]!) >>> 0
    const b = ((targetParts[0]! << 24) | (targetParts[1]! << 16) | (targetParts[2]! << 8) | targetParts[3]!) >>> 0
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (a & mask) === (b & mask)
  }
  return host === entryHost || host.endsWith(`.${entryHost}`)
}

export function matchesNoProxy(host: string, port: string, value = process.env.NO_PROXY ?? process.env.no_proxy): boolean {
  if (!value) return false
  return value.split(",").some((entry) => {
    const trimmed = entry.trim()
    if (trimmed.startsWith("*.")) return matchHostEntry(trimmed.slice(2), host, port)
    return matchHostEntry(trimmed, host, port)
  })
}

function isSnapshotReady(snapshot: EgressSnapshot, mode: EgressMode): boolean {
  return snapshot.mode === mode && (snapshot.phase === "ready" || snapshot.phase === "active")
}

/**
 * Pure routing table. Hostnames are matched before DNS so proxies resolve the
 * remote host themselves (no local DNS lookup leaks under WARP/Tor).
 */
export function decideRoute(
  mode: EgressMode,
  target: RouteTarget,
  snapshot: EgressSnapshot = getEgressSnapshot(),
  options: { noProxy?: string } = {},
): DecidedRoute {
  const parsed = parseTarget(target)
  if (!parsed) return { route: "direct", reason: "selected", host: "", needsTunnel: false }
  const { host, port } = parsed

  if (mode === "direct") return { route: "direct", reason: "selected", host, needsTunnel: false }
  if (isLoopbackHost(host)) return { route: "direct", reason: "loopback", host, needsTunnel: false }
  if (isPrivateHost(host)) return { route: "direct", reason: "private", host, needsTunnel: false }
  if (matchesNoProxy(host, port, options.noProxy ?? process.env.NO_PROXY ?? process.env.no_proxy)) {
    return { route: "direct", reason: "no_proxy", host, needsTunnel: false }
  }

  if (mode === "tor") {
    if (!isOpencodeHost(host)) return { route: "direct", reason: "not-tor-host", host, needsTunnel: false }
    if (!isSnapshotReady(snapshot, "tor")) return { route: "tor", reason: "not-ready", host, needsTunnel: true }
    return { route: "tor", reason: "tor-host", host, needsTunnel: true }
  }

  // WARP carries every request that would otherwise leave on the user's own IP.
  if (!isSnapshotReady(snapshot, "warp")) return { route: "warp", reason: "not-ready", host, needsTunnel: true }
  return { route: "warp", reason: "selected", host, needsTunnel: true }
}

export type TunnelTransport = "bun-proxy" | "curl-impersonate"

export function selectTransport(
  decision: DecidedRoute,
  snapshot: EgressSnapshot,
  options: { impersonate?: boolean } = {},
): TunnelTransport {
  if (decision.reason === "not-ready") throw new EgressNotReadyError(snapshot)
  if (decision.route === "direct") return "bun-proxy"
  const wantsImpersonate = options.impersonate ?? Boolean(findImpersonate())
  if (wantsImpersonate && isOpencodeHost(decision.host)) return "curl-impersonate"
  return "bun-proxy"
}

function tunnelProxyUrl(route: "warp" | "tor", snapshot: EgressSnapshot): string {
  if (route === "warp") {
    const url = snapshot.warp?.httpUrl
    if (!url) throw new EgressNotReadyError(snapshot, "WARP proxy endpoint is missing")
    return url
  }
  // Bun/Electron fetch only speak HTTP proxies; Tor's SOCKS listener is reached
  // through the app-owned loopback HTTP CONNECT bridge.
  const url = snapshot.tor?.httpUrl
  if (!url) throw new EgressNotReadyError(snapshot, "Tor HTTP bridge endpoint is missing")
  return url
}

function curlProxyUrl(route: "warp" | "tor", snapshot: EgressSnapshot): string {
  if (route === "warp") return tunnelProxyUrl("warp", snapshot)
  const socks = snapshot.tor?.socksUrl
  if (!socks) throw new EgressNotReadyError(snapshot, "Tor SOCKS endpoint is missing")
  return socks.replace(/^socks5:\/\//i, "socks5h://")
}

function withInit(input: RouteTarget, init: RequestInit | undefined): { input: Parameters<typeof fetch>[0]; init?: RequestInit } {
  return { input: input as Parameters<typeof fetch>[0], init }
}

async function sendRouted(
  baseFetch: typeof fetch,
  input: RouteTarget,
  init: RequestInit | undefined,
  decision: DecidedRoute,
  snapshot: EgressSnapshot,
  options: {
    allowImpersonate?: boolean
    directBase?: boolean
    baseTransport?: BaseRouteTransport
    onTransport?: (transport: RouteTransport) => void
  } = {},
): Promise<Response> {
  if (decision.reason === "not-ready") {
    logEgressDecision(decision.host, decision, undefined)
    throw new EgressNotReadyError(snapshot)
  }
  const endpoint =
    decision.route === "warp"
      ? safeEndpoint(snapshot.warp?.httpUrl)
      : decision.route === "tor"
        ? safeEndpoint(snapshot.tor?.httpUrl)
        : undefined
  logEgressDecision(decision.host, decision, endpoint)

  const directMode = snapshot.mode === "direct" && decision.route === "direct"
  if (directMode) {
    if (
      options.directBase !== false &&
      options.allowImpersonate !== false &&
      isOpencodeHost(decision.host) &&
      findImpersonate()
    ) {
      options.onTransport?.("curl-impersonate")
      return impersonateFetch(input, init, { proxy: undefined })
    }
    options.onTransport?.(options.baseTransport ?? "native")
    return baseFetch(input as Parameters<typeof fetch>[0], init)
  }

  const parsed = parseTarget(input)
  if (decision.route === "warp" && parsed?.url.protocol === "http:") {
    throw new Error(
      "Plain HTTP URLs cannot use WARP: wireproxy's HTTP listener only carries HTTPS CONNECT. Use an HTTPS URL or switch to Direct.",
    )
  }

  const proxy = decision.route === "direct" ? false : tunnelProxyUrl(decision.route, snapshot)
  const selected =
    decision.route !== "direct" && options.allowImpersonate !== false
      ? selectTransport(decision, snapshot)
      : "bun-proxy"
  const transport: RouteTransport =
    selected === "curl-impersonate" ? "curl-impersonate" : (options.baseTransport ?? "native")
  options.onTransport?.(transport)

  return routing.run(true, async () => {
    if (transport === "curl-impersonate") {
      return impersonateFetch(input, init, { proxy: curlProxyUrl(decision.route as "warp" | "tor", snapshot) })
    }
    const request = withInit(input, init)
    const nextInit = { ...(request.init ?? {}), proxy } as RequestInit & { proxy?: string | false }
    return baseFetch(request.input, nextInit as RequestInit)
  })
}

/**
 * Route one request through the current snapshot using a supplied base fetch
 * (the runtime outbound client or the captured native fetch).
 */
export async function routeFetch(
  input: RouteTarget,
  init?: RequestInit,
  options: {
    baseFetch?: typeof fetch
    baseTransport?: BaseRouteTransport
    allowImpersonate?: boolean
    snapshot?: EgressSnapshot
    directBase?: boolean
    onRoute?: RouteObserver
  } = {},
): Promise<Response> {
  const snapshot = options.snapshot ?? getEgressSnapshot()
  const base = options.baseFetch ?? rawFetch()
  const baseTransport: BaseRouteTransport = options.baseTransport ?? (options.baseFetch ? "unknown" : "native")
  const parsed = parseTarget(input)
  if (!parsed) return base(input as Parameters<typeof fetch>[0], init as RequestInit | undefined)
  const decision = decideRoute(snapshot.mode, input, snapshot)
  let transport: RouteTransport = baseTransport
  const response = await sendRouted(base, input, init, decision, snapshot, {
    allowImpersonate: options.allowImpersonate,
    directBase: options.directBase,
    baseTransport,
    onTransport: (next) => {
      transport = next
    },
  })
  options.onRoute?.(decision, { transport })
  return response
}

const ROUTED_FETCH = Symbol.for("larpcode.egress.routedFetch")

export function markRoutedFetch<T extends typeof fetch>(fetcher: T): T {
  Object.defineProperty(fetcher, ROUTED_FETCH, { value: true, enumerable: false })
  return fetcher
}

export function isRoutedFetch(fetcher: unknown): boolean {
  return typeof fetcher === "function" && (fetcher as { [ROUTED_FETCH]?: boolean })[ROUTED_FETCH] === true
}

export function assertCustomFetchUsable(customFetch: unknown, snapshot: EgressSnapshot = getEgressSnapshot()): void {
  if (snapshot.mode === "direct") return
  if (isRoutedFetch(customFetch)) return
  const label = snapshot.mode === "warp" ? "WARP" : "Tor"
  throw new Error(
    `This provider's custom fetch cannot use ${label}. Switch to Direct or remove the custom fetch.`,
  )
}

export type CertifiedFetch = { fetch: typeof fetch; init?: RequestInit }

/** Bun can carry TLS client certs and an explicit proxy on one request; Node cannot. */
export function supportsCertifiedProxy(runtime: { Bun?: unknown } = globalThis as { Bun?: unknown }): boolean {
  return typeof runtime.Bun !== "undefined"
}

/**
 * Combine client-cert TLS with the selected route. Bun can carry the TLS init
 * and explicit proxy on one request; otherwise fail closed rather than leak
 * direct.
 */
export async function routeCertifiedFetch(
  certified: CertifiedFetch,
  input: RouteTarget,
  init?: RequestInit,
  snapshot: EgressSnapshot = getEgressSnapshot(),
  options: { onRoute?: RouteObserver } = {},
): Promise<Response> {
  const parsed = parseTarget(input)
  if (!parsed) return certified.fetch(input as Parameters<typeof fetch>[0], init)
  const decision = decideRoute(snapshot.mode, input, snapshot)
  if (decision.reason === "not-ready") throw new EgressNotReadyError(snapshot)
  if (decision.route === "direct" && snapshot.mode === "direct") {
    const response = await certified.fetch(input as Parameters<typeof fetch>[0], { ...certified.init, ...(init ?? {}) })
    options.onRoute?.(decision, { transport: "native" })
    return response
  }
  if (!supportsCertifiedProxy()) {
    throw new Error(
      `Client TLS certificates cannot be combined with ${decision.route === "direct" ? "the selected tunnel" : decision.route === "warp" ? "WARP" : "Tor"} on this runtime. Switch to Direct or remove the client certificate.`,
    )
  }
  let transport: RouteTransport = "native"
  const response = await sendRouted(
    certified.fetch as unknown as typeof fetch,
    input,
    { ...(certified.init ?? {}), ...(init ?? {}) },
    decision,
    snapshot,
    {
      allowImpersonate: false,
      baseTransport: "native",
      onTransport: (next) => {
        transport = next
      },
    },
  )
  options.onRoute?.(decision, { transport })
  return response
}

type GlobalState = {
  installed?: boolean
  original?: typeof fetch
  wrapped?: typeof fetch
}

const globalKey = "__larpcodeEgressRouter"

function globalState(): { [key: string]: unknown } {
  return globalThis as unknown as { [key: string]: unknown }
}

/** Install the single global fetch wrapper. Idempotent; direct mode passes through untouched. */
export function installGlobalEgressFetch(): boolean {
  if (typeof globalThis.fetch !== "function") return false
  const holder = globalState()
  if (holder[globalKey] === true) return true
  const original = globalThis.fetch.bind(globalThis)
  setRawFetch(original as unknown as typeof fetch)
  const wrapped = markRoutedFetch((async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    if (routing.getStore()) return original(input, init)
    const snapshot = getEgressSnapshot()
    const parsed = parseTarget(input as RouteTarget)
    if (!parsed) return original(input, init)
    if (snapshot.mode === "direct") {
      if (isOpencodeHost(parsed.host) && findImpersonate()) {
        return impersonateFetch(input as RouteTarget, init, { proxy: undefined })
      }
      return original(input, init)
    }
    const decision = decideRoute(snapshot.mode, input as RouteTarget, snapshot)
    return sendRouted(original as unknown as typeof fetch, input as RouteTarget, init, decision, snapshot)
  }) as typeof globalThis.fetch)
  const state: GlobalState = { installed: true, original: original as typeof fetch, wrapped: wrapped as typeof fetch }
  holder[globalKey] = true
  holder[`${globalKey}.original`] = state.original
  holder[`${globalKey}.wrapped`] = state.wrapped
  globalThis.fetch = wrapped
  return true
}

/** Restore the fetch captured before installation (used by tests and embedders). */
export function uninstallGlobalEgressFetch(): boolean {
  const holder = globalState()
  if (holder[globalKey] !== true) return false
  const original = holder[`${globalKey}.original`] as typeof fetch | undefined
  if (original) globalThis.fetch = original
  delete holder[globalKey]
  delete holder[`${globalKey}.original`]
  delete holder[`${globalKey}.wrapped`]
  return true
}

/** Seed the process snapshot from persisted settings before the server starts. */
export function seedEgressSnapshot(mode: EgressMode): EgressSnapshot {
  const current = getEgressSnapshot()
  if (mode === "direct") {
    if (current.mode === "direct" && current.phase === "off") return current
    return setEgressSnapshot({ mode: "direct", phase: "off" })
  }
  const label = mode === "warp" ? "WARP" : "Tor"
  return setEgressSnapshot({
    mode,
    phase: "starting",
    step: `Starting ${label}`,
    error: `Waiting for ${label} to become ready`,
  })
}

/** RFC1918/ULA helpers exported for tests and diagnostics. */
export function classifyHost(hostname: string): Extract<RouteReason, "loopback" | "private"> | undefined {
  const host = normalizeHost(hostname)
  if (isLoopbackHost(host)) return "loopback"
  if (isPrivateHost(host)) return "private"
  return undefined
}
