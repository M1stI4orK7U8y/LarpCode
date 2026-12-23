// Server-owned egress service. This is the only place that starts/stops the
// WARP wireproxy and Tor children, proves readiness, rotates identities, and
// publishes the shared router snapshot. UI/API projections strip credentials;
// the authenticated /_larpcode/egress/client endpoint is the only place
// clients receive loopback proxy URLs.

import { join } from "node:path"
import {
  EgressNotReadyError,
  clientDescriptor,
  getEgressSnapshot,
  markIpBurned,
  publicEgressState,
  recordRotationHistory,
  setEgressSnapshot,
  subscribeEgress,
  updateEgressSnapshot,
  writeDiag,
  type EgressClientDescriptor,
  type EgressMode,
  type EgressPhase,
  type EgressSnapshot,
  type PublicEgressState,
  type RouteReason,
  type RotationHistoryEntry,
} from "@opencode/util/larpcode-egress-state"
import {
  burnIp,
  burnedIps,
  clearBurnedIps,
  ipUsage,
  recordRotation,
  rotationHistory,
} from "@opencode/util/larpcode-egress-history"
import { canonicalEgressIdentity } from "@opencode/util/larpcode-egress-identity"
import {
  decideRoute,
  installGlobalEgressFetch,
  routeFetch,
  selectTransport,
} from "@opencode/util/larpcode-egress-router"
import { inspect } from "@opencode/util/larpcode-dependencies"
import { reserveRotation } from "@opencode/util/larpcode-rotation-limit"
import * as LarpcodeSettings from "@opencode/util/larpcode-settings"
import {
  probeWarpTrace,
  rotateWarp,
  setupWarp,
  stopWarp,
  waitForWarpTrace,
  warpStateDir,
  type WarpTunnel,
} from "@opencode/util/larpcode-warp"
import { rotateMasque, setupMasque, stopMasque } from "@opencode/util/larpcode-masque"
import type { WarpProtocol } from "@opencode/util/larpcode-settings"
import { registrationBackoffRemaining } from "@opencode/util/larpcode-warp-pool"
import {
  probeTorExit,
  rotateTor,
  setupTor,
  stopTor,
  torStateDir,
  type TorTunnel,
} from "./larpcode-tor.js"

export type Egress = EgressMode

export type RotationOutcome = {
  readonly status: "rotated" | "same_ip" | "unverified" | "failed"
  readonly mode: EgressMode
  readonly ip_before: string | null
  readonly ip_after: string | null
  readonly steps: string[]
  readonly step?: string
  readonly error?: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
}

export type EgressProbeResult = {
  readonly url: string
  readonly ok: boolean
  readonly status?: number
  readonly durationMs: number
  readonly error?: string
  readonly exitIp?: string
}

export type EgressOperationResult = {
  readonly ok: boolean
  readonly state: PublicEgressState
  readonly error?: string
  readonly outcome?: RotationOutcome
  readonly probe?: EgressProbeResult
}

export type ReadinessItem = {
  readonly id: "mode" | "dependencies" | "tunnel" | "verified" | "autoRotate"
  readonly ok: boolean
  readonly label: string
  readonly detail: string
  readonly hint?: string
  readonly fix?: "setup" | "test" | "mode"
}

export type EgressReadiness = {
  readonly ready: boolean
  readonly mode: EgressMode
  readonly items: ReadinessItem[]
}

export type RoutePreview = {
  readonly ok: boolean
  readonly url: string
  readonly host?: string
  readonly mode: EgressMode
  readonly route?: EgressMode
  readonly reason?: RouteReason
  readonly needsTunnel?: boolean
  readonly transport?: string
  readonly ready: boolean
  readonly error?: string
}

let ownerValue: string | undefined
let started = false
let activeWarp: WarpTunnel | undefined
let activeWarpProtocol: WarpProtocol | undefined
let activeTor: TorTunnel | undefined
let queue: Promise<unknown> = Promise.resolve()
type OperationToken = {
  readonly preempt: number
  cancelled: boolean
  tunnelSeq: number
  readonly cancel: () => void
  readonly cancelledPromise: Promise<void>
}
let preemptGeneration = 0
let tunnelRequests = 0
let activeToken: OperationToken | undefined
let activeRun: Promise<unknown> | undefined
const operationTokens = new Set<OperationToken>()
let watchdogTimer: ReturnType<typeof setInterval> | undefined
let watchdogFailures = 0
let watchdogMode: EgressMode | undefined
let watchdogRunning = false

/** Bounds for real WARP child operations so startup/rotation cannot hang forever. */
const WARP_ENDPOINT_ATTEMPTS = 2
/** Give a cancelled WARP operation a moment to unwind before Direct stops tunnels. */
const PREEMPT_GRACE_MS = 150

const defaultOperations = {
  setupWarp,
  stopWarp,
  rotateWarp,
  setupMasque,
  stopMasque,
  rotateMasque,
  waitForWarpTrace,
  setupTor,
  stopTor,
  rotateTor,
  probeTorExit,
}

/** Guidance shown when MASQUE identities are limited; never a Tor fallback. */
const MASQUE_SWITCH_HINT = "Try switching the WARP protocol to WireGuard in Network settings."
const MASQUE_HINT_STEPS = new Set(["register", "burned", "same-ip", "rate-limit", "trace", "dependency", "install-usque"])

function withMasqueHint(protocol: WarpProtocol, step: string | undefined, error: string): string {
  if (protocol !== "masque") return error
  if (step !== undefined && !MASQUE_HINT_STEPS.has(step)) return error
  if (error.includes("WireGuard")) return error
  return `${error.replace(/\.+$/, "")}. ${MASQUE_SWITCH_HINT}`
}

type EgressOperations = typeof defaultOperations

let operations: EgressOperations = { ...defaultOperations }

export type EgressTestOverrides = Partial<EgressOperations>

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const WATCHDOG_INTERVAL_MS = 15_000
export const WATCHDOG_FAILURE_THRESHOLD = 3

function resetWatchdogProgress(): void {
  watchdogFailures = 0
  watchdogMode = undefined
}

export function egressOwner(): string {
  if (ownerValue) return ownerValue
  if (process.env.LARPCODE_EGRESS_OWNER) ownerValue = process.env.LARPCODE_EGRESS_OWNER
  else if (process.argv.includes("--service")) ownerValue = "desktop"
  else ownerValue = `cli-${process.pid}`
  return ownerValue
}

function createOperationToken(preempt: number): OperationToken {
  let cancel!: () => void
  const cancelledPromise = new Promise<void>((resolve) => {
    cancel = resolve
  })
  return { preempt, cancelled: false, tunnelSeq: tunnelRequests, cancel, cancelledPromise }
}

/** Record that this operation is about to start or rotate a tunnel. */
function markTunnelOperation(token: OperationToken): void {
  tunnelRequests += 1
  token.tunnelSeq = tunnelRequests
}

/**
 * A cancelled operation's late cleanup must not stop a tunnel that a newer
 * WARP/Tor operation has since started. Direct preemption does not count as a
 * new tunnel request, so leftover children still get stopped when no newer
 * tunnel operation exists.
 */
function supersededTunnelCleanup(token: OperationToken): boolean {
  return token.tunnelSeq !== tunnelRequests
}

function cancelOperationTokens(): void {
  for (const token of operationTokens) {
    token.cancelled = true
    token.cancel()
  }
}

function enqueue<T>(task: (token: OperationToken) => Promise<T>, skipped: () => T): Promise<T> {
  const token = createOperationToken(preemptGeneration)
  operationTokens.add(token)
  const run = async (): Promise<T> => {
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    activeToken = token
    const taskPromise = task(token)
    activeRun = taskPromise
    try {
      return await taskPromise
    } finally {
      if (activeToken === token) activeToken = undefined
      if (activeRun === taskPromise) activeRun = undefined
    }
  }
  const next = queue.then(run, run)
  const settled = next.finally(() => {
    operationTokens.delete(token)
  })
  queue = settled.then(
    () => undefined,
    () => undefined,
  )
  return Promise.race([settled, token.cancelledPromise.then(() => skipped())])
}

/**
 * Cancel anything in flight and run a Direct switch immediately instead of
 * waiting behind a WARP startup/rotation that may take a long time (or hang).
 * The cancelled task is expected to unwind on its own; its state writes are
 * guarded by its token so it cannot overwrite the Direct snapshot.
 */
function enqueuePreempting<T>(task: (token: OperationToken) => Promise<T>, skipped: () => T): Promise<T> {
  preemptGeneration += 1
  cancelOperationTokens()
  const previous = activeRun
  const token = createOperationToken(preemptGeneration)
  operationTokens.add(token)
  const run = async (): Promise<T> => {
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    if (previous) {
      await Promise.race([
        previous.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, PREEMPT_GRACE_MS)
          ;(timer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    }
    if (token.cancelled || token.preempt !== preemptGeneration) {
      token.cancelled = true
      return skipped()
    }
    activeToken = token
    const taskPromise = task(token)
    activeRun = taskPromise
    try {
      return await taskPromise
    } finally {
      if (activeToken === token) activeToken = undefined
      if (activeRun === taskPromise) activeRun = undefined
    }
  }
  const next = run()
  const settled = next.finally(() => {
    operationTokens.delete(token)
  })
  queue = settled.then(
    () => undefined,
    () => undefined,
  )
  return settled
}

function isCancelled(token: OperationToken): boolean {
  return token.cancelled || token.preempt !== preemptGeneration
}

function cancelledOperation(mode: EgressMode): EgressOperationResult {
  return {
    ok: false,
    state: getEgressState(),
    error: `mode: ${badge(mode)} operation was cancelled because egress switched to Direct.`,
  }
}

function badge(mode: EgressMode): string {
  return mode === "warp" ? "WARP" : mode === "tor" ? "Tor" : "Direct"
}

/** Snapshot fields that must survive mode switches, stops, and failures. */
function historyFields(current: EgressSnapshot) {
  return {
    lastRotation: current.lastRotation,
    history: current.history,
    requestLog: current.requestLog,
    ipUsage: current.ipUsage,
  }
}

function logRotation(entry: RotationHistoryEntry): void {
  recordRotationHistory(entry)
  try {
    recordRotation(entry)
  } catch {
    /* history persistence is best effort */
  }
  if (entry.status === "same_ip" && entry.ipAfter) {
    burnIp(entry.ipAfter, "rotation returned the same IP", entry.mode, entry.at)
    markIpBurned(entry.ipAfter, entry.at)
  }
}

/** Mark an exit IP (or IPv6 /64 prefix) as burned, for example after a quota refusal. */
export function burnEgressIp(
  ip: string | undefined | null,
  reason = "quota limit",
  mode?: EgressMode,
): string | undefined {
  if (!ip) return undefined
  const identity = canonicalEgressIdentity(ip) || ip.trim()
  if (!identity) return undefined
  const current = getEgressSnapshot()
  const burnMode = mode ?? (current.mode === "direct" ? undefined : current.mode)
  burnIp(identity, reason, burnMode)
  markIpBurned(identity)
  return identity
}

/** Mark the current verified exit IP as burned (for example after a quota refusal). */
export function burnCurrentEgressIp(reason = "quota limit"): string | undefined {
  const current = getEgressSnapshot()
  if (current.mode === "direct" || !current.exitIp) return undefined
  return burnEgressIp(current.exitIp, reason, current.mode)
}

export function getRotationHistory(limit = 20) {
  return rotationHistory(limit)
}

export function getBurnedIps() {
  return burnedIps()
}

export function clearBurnedEgressIps(): void {
  clearBurnedIps()
  updateEgressSnapshot((current) => ({
    ...current,
    ipUsage: current.ipUsage?.map((item) => {
      const { burnedAt: _burnedAt, ...rest } = item
      return rest
    }),
  }), false)
}

export function getIpUsage() {
  return ipUsage()
}

/** Readiness checklist for the current mode: mode, deps, tunnel, verification, auto-rotate. */
export function readinessEgress(): EgressReadiness {
  const current = getEgressSnapshot()
  const settings = LarpcodeSettings.resolved()
  const mode = current.mode
  const report = inspect()
  const protocol = activeWarpProtocol ?? settings.warpProtocol
  const needed =
    mode === "tor"
      ? ["tor"]
      : mode === "warp"
        ? protocol === "masque"
          ? ["usque"]
          : ["wireproxy", "wgcf"]
        : []
  const relevant = report.dependencies.filter((dependency) => needed.includes(dependency.id))
  const missing = relevant.filter((dependency) => !dependency.installed)
  const tunnelReady = current.phase === "ready" || current.phase === "active"
  const verified = Boolean(current.exitIp && current.verifiedAt)
  const items: ReadinessItem[] = [
    {
      id: "mode",
      ok: true,
      label: "Mode selected",
      detail: mode === "direct" ? "Direct — no tunnel" : badge(mode),
      ...(mode === "direct" ? { hint: "Select WARP or Tor to route traffic through a tunnel." } : {}),
    },
  ]
  if (mode !== "direct") {
    items.push(
      {
        id: "dependencies",
        ok: missing.length === 0,
        label: "Dependencies",
        detail:
          missing.length === 0
            ? relevant.map((dependency) => `${dependency.name} installed`).join(", ") || "Installed"
            : `Missing: ${missing.map((dependency) => dependency.name).join(", ")}`,
        ...(missing.length > 0 ? { hint: "Run `larpcode egress setup` or open Settings › Network.", fix: "setup" as const } : {}),
      },
      {
        id: "tunnel",
        ok: tunnelReady,
        label: `${badge(mode)} tunnel`,
        detail: tunnelReady ? "Ready" : [current.phase, current.step].filter(Boolean).join(" — "),
        ...(!tunnelReady
          ? { hint: current.error ?? "Start the tunnel from Settings › Network or run `larpcode egress setup`.", fix: "setup" as const }
          : {}),
      },
      {
        id: "verified",
        ok: verified,
        label: "Exit verified",
        detail: verified
          ? `${current.exitIp}${mode === "warp" ? " · WARP on" : " · Tor circuit"}`
          : "No verified exit IP yet",
        ...(!verified ? { hint: "Run a connection test.", fix: "test" as const } : {}),
      },
      {
        id: "autoRotate",
        ok: true,
        label: "Auto-rotate",
        detail: settings.autoRotate
          ? `On · ${settings.autoRotateMaxPerHour}/hour cap${settings.resumeAfterRotation ? " · retries once after rotation" : ""}`
          : "Off",
      },
    )
  }
  return {
    ready: mode === "direct" || (missing.length === 0 && tunnelReady && verified),
    mode,
    items,
  }
}

/** Pure routing preview: which route a URL would take with the current snapshot. */
export function previewEgressRoute(target: string): RoutePreview {
  const current = getEgressSnapshot()
  const ready = current.mode === "direct" || current.phase === "ready" || current.phase === "active"
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return { ok: false, url: target, mode: current.mode, ready, error: "Enter a valid http(s) URL." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, url: target, host: url.hostname, mode: current.mode, ready, error: "Only http and https URLs can be previewed." }
  }
  const decision = decideRoute(current.mode, url, current)
  let transport: string | undefined
  let error: string | undefined
  try {
    transport = selectTransport(decision, current)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  if (decision.route === "warp" && url.protocol === "http:") {
    error = "Plain HTTP URLs cannot use WARP; the WARP proxy only carries HTTPS CONNECT."
  }
  return {
    ok: error === undefined,
    url: url.href,
    host: decision.host,
    mode: current.mode,
    route: decision.route,
    reason: decision.reason,
    needsTunnel: decision.needsTunnel,
    transport,
    ready,
    error,
  }
}

async function probeTarget(target: string): Promise<EgressProbeResult> {
  const started = Date.now()
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return { url: target, ok: false, durationMs: 0, error: "Enter a valid http(s) URL." }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { url: target, ok: false, durationMs: 0, error: "Only http and https URLs can be probed." }
  }
  try {
    const snapshot = getEgressSnapshot()
    const response = await routeFetch(url, { method: "GET", signal: AbortSignal.timeout(15_000) }, { snapshot })
    const durationMs = Date.now() - started
    let exitIp: string | undefined
    if (url.hostname === "www.cloudflare.com" && url.pathname.includes("/cdn-cgi/trace")) {
      try {
        const text = await response.text()
        exitIp = /^ip=(.+)$/m.exec(text)?.[1]?.trim()
      } catch {
        /* body is optional */
      }
    }
    return {
      url: url.href,
      ok: response.ok,
      status: response.status,
      durationMs,
      ...(response.ok ? {} : { error: `HTTP ${response.status}` }),
      ...(exitIp ? { exitIp } : {}),
    }
  } catch (error) {
    return {
      url: url.href,
      ok: false,
      durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function warpSnapshotEndpoint(tunnel: WarpTunnel) {
  return {
    httpUrl: tunnel.httpUrl,
    ...(tunnel.socksUrl ? { socksUrl: tunnel.socksUrl } : {}),
    ...(tunnel.healthPort !== undefined ? { healthPort: tunnel.healthPort } : {}),
    exitIp: tunnel.exitIp,
  }
}

export function getEgressState(): PublicEgressState {
  return publicEgressState(getEgressSnapshot())
}

export function getClientDescriptor(): EgressClientDescriptor {
  return clientDescriptor(getEgressSnapshot())
}

export function waitForEgressChange(listener: (state: EgressSnapshot) => void): () => void {
  return subscribeEgress(listener)
}

function waitForPhase(phases: ReadonlyArray<EgressPhase>, timeoutMs: number): Promise<EgressSnapshot> {
  const current = getEgressSnapshot()
  if (phases.includes(current.phase)) return Promise.resolve(current)
  return new Promise((resolve) => {
    let done = false
    const finish = (snapshot: EgressSnapshot) => {
      if (done) return
      done = true
      clearTimeout(timer)
      unsubscribe()
      resolve(snapshot)
    }
    const timer = setTimeout(() => finish(getEgressSnapshot()), timeoutMs)
    const unsubscribe = subscribeEgress((snapshot) => {
      if (phases.includes(snapshot.phase)) finish(snapshot)
    })
  })
}

/** Startup gate for model requests: wait briefly, then fail closed with an actionable error. */
export async function waitEgressReady(timeoutMs = 15_000, rotationTimeoutMs = 20_000): Promise<EgressSnapshot> {
  let snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  if (!started) await startEgressService()
  snapshot = getEgressSnapshot()
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  if (snapshot.phase === "starting" || snapshot.phase === "stopping" || snapshot.phase === "off") {
    snapshot = await waitForPhase(["ready", "active", "failed", "off"], timeoutMs)
  } else if (snapshot.phase === "rotating") {
    snapshot = await waitForPhase(["ready", "active", "failed", "off"], rotationTimeoutMs)
  }
  if (snapshot.mode === "direct") return snapshot
  if (snapshot.phase === "ready" || snapshot.phase === "active") return snapshot
  throw new EgressNotReadyError(snapshot, snapshot.phase === "starting" ? "timed out waiting for readiness" : undefined)
}

async function stopActive(): Promise<void> {
  const owner = egressOwner()
  activeWarp = undefined
  activeWarpProtocol = undefined
  activeTor = undefined
  const errors: string[] = []
  try {
    await operations.stopWarp(owner)
  } catch (error) {
    errors.push(`WARP stop failed: ${errorMessage(error)}`)
  }
  try {
    await operations.stopMasque(owner)
  } catch (error) {
    errors.push(`WARP MASQUE stop failed: ${errorMessage(error)}`)
  }
  try {
    await operations.stopTor(owner)
  } catch (error) {
    errors.push(`Tor stop failed: ${errorMessage(error)}`)
  }
  if (errors.length > 0) throw new Error(errors.join("; "))
}

function failedOperation(
  mode: EgressMode,
  step: string,
  error: string,
  carried: ReturnType<typeof historyFields>,
): EgressOperationResult {
  setEgressSnapshot({
    mode,
    phase: "failed",
    step,
    error,
    retryable: true,
    installing: undefined,
    ...carried,
  })
  writeDiag(`[egress] ${mode} ${step} failed: ${error}`)
  return { ok: false, state: getEgressState(), error: `${step}: ${error}` }
}

async function applyModeLocked(
  mode: EgressMode,
  token: OperationToken,
  options: { keepRotation?: boolean } = {},
): Promise<EgressOperationResult> {
  const previous = getEgressSnapshot()
  const carried = historyFields(previous)
  if (isCancelled(token)) return cancelledOperation(mode)
  try {
    await stopActive()
  } catch (error) {
    if (isCancelled(token)) return cancelledOperation(mode)
    return failedOperation(mode, "stop", errorMessage(error), carried)
  }
  if (isCancelled(token)) return cancelledOperation(mode)
  if (mode === "direct") {
    setEgressSnapshot({ mode: "direct", phase: "off", ...carried })
    return { ok: true, state: getEgressState() }
  }
  markTunnelOperation(token)
  if (mode === "warp") {
    const protocol = LarpcodeSettings.resolved().warpProtocol
    setEgressSnapshot({
      mode: "warp",
      phase: "starting",
      step: "Starting WARP",
      error: undefined,
      installing: undefined,
      ...carried,
    })
    try {
      return await enqueueFreeSetupWarp(carried, token, protocol)
    } catch (error) {
      if (isCancelled(token)) return cancelledOperation("warp")
      activeWarp = undefined
      return failedOperation("warp", "startup", errorMessage(error), carried)
    }
  }
  setEgressSnapshot({
    mode: "tor",
    phase: "starting",
    step: "Starting Tor",
    error: undefined,
    installing: undefined,
    ...carried,
  })
  try {
    const outcome = await operations.setupTor({
      owner: egressOwner(),
      log: (line) => writeDiag(line),
      onInstalling: (info) => {
        if (isCancelled(token)) return
        updateEgressSnapshot((current) => ({
          ...current,
          installing: info,
          step: info ? `Installing ${info.name} ${info.version}` : current.step,
        }))
      },
    })
    if (isCancelled(token)) {
      if (supersededTunnelCleanup(token)) return cancelledOperation("tor")
      if (outcome.ok) {
        try {
          await operations.stopTor(egressOwner())
        } catch {
          /* cancelled startup cleanup is best effort */
        }
      }
      activeTor = undefined
      return cancelledOperation("tor")
    }
    if (!outcome.ok) {
      activeTor = undefined
      setEgressSnapshot({
        mode: "tor",
        phase: "failed",
        step: outcome.step,
        error: outcome.error,
        retryable: true,
        installing: undefined,
        ...carried,
      })
      return { ok: false, state: getEgressState(), error: `${outcome.step}: ${outcome.error}` }
    }
    activeTor = outcome.tunnel
    setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      tor: {
        socksUrl: outcome.tunnel.socksUrl,
        httpUrl: outcome.tunnel.httpUrl,
        httpPort: outcome.tunnel.httpPort,
        controlPort: outcome.tunnel.controlPort,
        exitIp: outcome.tunnel.exitIp,
      },
      exitIp: outcome.tunnel.exitIp,
      verifiedAt: Date.now(),
      step: undefined,
      error: undefined,
      retryable: undefined,
      installing: undefined,
      ...carried,
    })
    return { ok: true, state: getEgressState() }
  } catch (error) {
    if (isCancelled(token)) return cancelledOperation("tor")
    activeTor = undefined
    return failedOperation("tor", "startup", errorMessage(error), carried)
  }
}

async function enqueueFreeSetupWarp(
  carried: ReturnType<typeof historyFields>,
  token: OperationToken,
  protocol: WarpProtocol,
): Promise<EgressOperationResult> {
  const setup = protocol === "masque" ? operations.setupMasque : operations.setupWarp
  const outcome = await setup({
    owner: egressOwner(),
    log: (line) => writeDiag(line),
    onInstalling: (info) => {
      if (isCancelled(token)) return
      updateEgressSnapshot((current) => ({
        ...current,
        installing: info,
        step: info ? `Installing ${info.name} ${info.version}` : current.step,
      }))
    },
    cancelled: () => isCancelled(token),
    maxEndpointAttempts: WARP_ENDPOINT_ATTEMPTS,
  })
  if (isCancelled(token) || (!outcome.ok && outcome.step === "cancelled")) {
    if (supersededTunnelCleanup(token)) return cancelledOperation("warp")
    if (outcome.ok) {
      const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
      try {
        await stop(egressOwner())
      } catch {
        /* cancelled startup cleanup is best effort */
      }
    }
    activeWarp = undefined
    activeWarpProtocol = undefined
    return cancelledOperation("warp")
  }
  if (!outcome.ok) {
    const error = withMasqueHint(protocol, outcome.step, outcome.error)
    activeWarp = undefined
    activeWarpProtocol = undefined
    setEgressSnapshot({
      mode: "warp",
      phase: "failed",
      step: outcome.step,
      error,
      retryable: true,
      installing: undefined,
      ...carried,
    })
    return { ok: false, state: getEgressState(), error: `${outcome.step}: ${error}` }
  }
  activeWarp = outcome.tunnel
  activeWarpProtocol = protocol
  setEgressSnapshot({
    mode: "warp",
    phase: "ready",
    warp: warpSnapshotEndpoint(outcome.tunnel),
    exitIp: outcome.tunnel.exitIp,
    verifiedAt: Date.now(),
    step: undefined,
    error: undefined,
    retryable: undefined,
    installing: undefined,
    ...carried,
  })
  return { ok: true, state: getEgressState() }
}

/**
 * Start the server's egress lifecycle from persisted settings. Seed the
 * snapshot synchronously before any model request can run; setup proceeds in
 * the background and requests fail closed until readiness is proven.
 */
export function startEgressWatchdog(intervalMs = WATCHDOG_INTERVAL_MS): void {
  if (watchdogTimer) return
  watchdogTimer = setInterval(() => {
    void watchdogTick()
  }, intervalMs)
  const timer = watchdogTimer as unknown as { unref?: () => void }
  timer.unref?.()
}

export function stopEgressWatchdog(): void {
  resetWatchdogProgress()
  if (!watchdogTimer) return
  clearInterval(watchdogTimer)
  watchdogTimer = undefined
}

export async function watchdogTick(): Promise<void> {
  if (watchdogRunning) return
  watchdogRunning = true
  try {
    const snapshot = getEgressSnapshot()
    if (snapshot.mode === "direct" || (snapshot.phase !== "ready" && snapshot.phase !== "active")) {
      resetWatchdogProgress()
      return
    }
    if (watchdogMode !== snapshot.mode) {
      watchdogMode = snapshot.mode
      watchdogFailures = 0
    }
    if (snapshot.mode === "warp") {
      const httpUrl = activeWarp?.httpUrl ?? snapshot.warp?.httpUrl
      if (!httpUrl) return
      const trace = await probeWarpTrace(httpUrl, 5_000)
      const current = getEgressSnapshot()
      if (current.mode !== "warp" || (current.phase !== "ready" && current.phase !== "active")) return
      if (!trace.ok) {
        watchdogFailures += 1
        writeDiag(
          `[egress] watchdog warp probe failed (${watchdogFailures}/${WATCHDOG_FAILURE_THRESHOLD}): ${trace.error}`,
        )
        if (watchdogFailures < WATCHDOG_FAILURE_THRESHOLD) return
        watchdogFailures = 0
        activeWarp = undefined
        activeWarpProtocol = undefined
        void stopWarp(egressOwner()).catch(() => undefined)
        void stopMasque(egressOwner()).catch(() => undefined)
        updateEgressSnapshot((snap) => ({
          ...snap,
          phase: "failed",
          step: "watchdog",
          error: `WARP health check failed: ${trace.error}`,
          retryable: true,
        }))
        writeDiag(`[egress] watchdog warp failed: ${trace.error}`)
        return
      }
      watchdogFailures = 0
      if (trace.ip !== current.exitIp) {
        writeDiag(`[egress] watchdog warp ip changed ${current.exitIp ?? "unknown"} -> ${trace.ip}`)
        if (activeWarp) activeWarp = { ...activeWarp, exitIp: trace.ip }
        updateEgressSnapshot((snap) => ({
          ...snap,
          exitIp: trace.ip,
          verifiedAt: Date.now(),
          warp: snap.warp ? { ...snap.warp, exitIp: trace.ip } : snap.warp,
        }))
      }
      return
    }
    if (snapshot.mode === "tor") {
      const tor = activeTor ?? parseTorFromSnapshot(snapshot)
      if (!tor) return
      const proof = await probeTorExit(tor.socksPort, 5_000)
      const current = getEgressSnapshot()
      if (current.mode !== "tor" || (current.phase !== "ready" && current.phase !== "active")) return
      if (!proof.ok) {
        watchdogFailures += 1
        writeDiag(
          `[egress] watchdog tor probe failed (${watchdogFailures}/${WATCHDOG_FAILURE_THRESHOLD}): ${proof.error}`,
        )
        if (watchdogFailures < WATCHDOG_FAILURE_THRESHOLD) return
        watchdogFailures = 0
        activeTor = undefined
        void stopTor(egressOwner()).catch(() => undefined)
        updateEgressSnapshot((snap) => ({
          ...snap,
          phase: "failed",
          step: "watchdog",
          error: `Tor health check failed: ${proof.error}`,
          retryable: true,
        }))
        writeDiag(`[egress] watchdog tor failed: ${proof.error}`)
        return
      }
      watchdogFailures = 0
      if (proof.ip !== current.exitIp) {
        writeDiag(`[egress] watchdog tor ip changed ${current.exitIp ?? "unknown"} -> ${proof.ip}`)
        if (activeTor) activeTor = { ...activeTor, exitIp: proof.ip }
        updateEgressSnapshot((snap) => ({
          ...snap,
          exitIp: proof.ip,
          verifiedAt: Date.now(),
          tor: snap.tor ? { ...snap.tor, exitIp: proof.ip } : snap.tor,
        }))
      }
    }
  } finally {
    watchdogRunning = false
  }
}

export async function startEgressService(): Promise<PublicEgressState> {
  if (started) return getEgressState()
  started = true
  installGlobalEgressFetch()
  startEgressWatchdog()
  const mode = LarpcodeSettings.resolved().egress
  if (mode === "direct") {
    setEgressSnapshot({ mode: "direct", phase: "off" })
    return getEgressState()
  }
  setEgressSnapshot({
    mode,
    phase: "starting",
    step: mode === "warp" ? "Starting WARP" : "Starting Tor",
    error: `Waiting for ${badge(mode)} to become ready`,
  })
  void enqueue(
    (token) => applyModeLocked(mode, token),
    () => cancelledOperation(mode),
  ).catch((error: unknown) => {
    writeDiag(`[egress] startup failed: ${errorMessage(error)}`)
    updateEgressSnapshot({
      phase: "failed",
      step: "startup",
      error: errorMessage(error),
      retryable: true,
      installing: undefined,
    })
  })
  return getEgressState()
}

export async function applyEgressMode(
  mode: EgressMode,
  options: { force?: boolean } = {},
): Promise<EgressOperationResult> {
  started = true
  const task = async (token: OperationToken): Promise<EgressOperationResult> => {
    if (isCancelled(token)) return cancelledOperation(mode)
    try {
      const current = getEgressSnapshot()
      if (!options.force && current.mode === mode && (mode === "direct" || current.phase === "ready" || current.phase === "active")) {
        return { ok: true, state: getEgressState() }
      }
      writeDiag(`[egress] apply mode=${mode}`)
      return await applyModeLocked(mode, token)
    } catch (error) {
      if (isCancelled(token)) return cancelledOperation(mode)
      return failedOperation(mode, "apply", errorMessage(error), historyFields(getEgressSnapshot()))
    }
  }
  if (mode === "direct") {
    return enqueuePreempting(task, () => cancelledOperation(mode))
  }
  return enqueue(task, () => cancelledOperation(mode))
}

export async function setupEgress(): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueue(
    async (token) => {
      let mode: EgressMode = getEgressSnapshot().mode
      try {
        mode = LarpcodeSettings.resolved().egress
        fallbackMode = mode
        if (isCancelled(token)) return cancelledOperation(mode)
        if (mode === "direct") {
          return { ok: false, state: getEgressState(), error: "Select Cloudflare WARP or Tor first." }
        }
        return await applyModeLocked(mode, token)
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(mode)
        return failedOperation(mode, "setup", errorMessage(error), historyFields(getEgressSnapshot()))
      }
    },
    () => cancelledOperation(fallbackMode),
  )
}

export async function stopEgress(): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueue(
    async (token) => {
      const current = getEgressSnapshot()
      const mode = current.mode
      fallbackMode = mode
      if (isCancelled(token)) return cancelledOperation(mode)
      const carried = historyFields(current)
      try {
        await stopActive()
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(mode)
        const message = errorMessage(error)
        writeDiag(`[egress] stop failed mode=${mode}: ${message}`)
        setEgressSnapshot({
          mode,
          phase: "failed",
          step: "stop",
          error: message,
          retryable: true,
          installing: undefined,
          ...carried,
        })
        return { ok: false, state: getEgressState(), error: `stop: ${message}` }
      }
      if (isCancelled(token)) return cancelledOperation(mode)
      if (mode === "direct") {
        setEgressSnapshot({ mode: "direct", phase: "off", ...carried })
        return { ok: true, state: getEgressState() }
      }
      const label = badge(mode)
      setEgressSnapshot({
        mode,
        phase: "failed",
        step: "Stopped",
        error: `${label} is stopped. Open Network settings to start it or switch to Direct.`,
        retryable: true,
        ...carried,
      })
      return { ok: true, state: getEgressState() }
    },
    () => cancelledOperation(fallbackMode),
  )
}

export async function testEgress(target?: string): Promise<EgressOperationResult> {
  started = true
  let fallbackMode: EgressMode = getEgressSnapshot().mode
  return enqueue(
    async (token) => {
      const initial = getEgressSnapshot()
      fallbackMode = initial.mode
      if (isCancelled(token)) return cancelledOperation(initial.mode)
      try {
        const current = getEgressSnapshot()
        if (current.mode === "direct") {
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("direct")
          if (probe && !probe.ok) {
            return { ok: false, state: getEgressState(), error: probe.error, probe }
          }
          return { ok: true, state: getEgressState(), ...(probe ? { probe } : {}) }
        }
        if (current.mode === "warp") {
          const httpUrl = activeWarp?.httpUrl ?? current.warp?.httpUrl
          if (!httpUrl) {
            return { ok: false, state: getEgressState(), error: "WARP is not running." }
          }
          const trace = await operations.waitForWarpTrace(httpUrl, 10_000)
          if (isCancelled(token)) return cancelledOperation("warp")
          if (!trace.ok) {
            const protocol = activeWarpProtocol ?? LarpcodeSettings.resolved().warpProtocol
            const stop = protocol === "masque" ? operations.stopMasque : operations.stopWarp
            activeWarp = undefined
            activeWarpProtocol = undefined
            try {
              await stop(egressOwner())
            } catch (error) {
              writeDiag(`[egress] test stop WARP failed: ${errorMessage(error)}`)
            }
            if (isCancelled(token)) return cancelledOperation("warp")
            setEgressSnapshot({
              mode: "warp",
              phase: "failed",
              step: "test",
              error: trace.error,
              retryable: true,
              ...historyFields(current),
            })
            return { ok: false, state: getEgressState(), error: trace.error }
          }
          const updated = updateEgressSnapshot({
            ...current,
            phase: current.phase === "active" ? "active" : "ready",
            step: undefined,
            error: undefined,
            exitIp: trace.ip,
            verifiedAt: Date.now(),
            warp: current.warp ? { ...current.warp, exitIp: trace.ip } : current.warp,
          })
          if (activeWarp) activeWarp = { ...activeWarp, exitIp: trace.ip }
          const probe = target ? await probeTarget(target) : undefined
          if (isCancelled(token)) return cancelledOperation("warp")
          if (probe && !probe.ok) {
            return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
          }
          return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
        }
        const tor = activeTor ?? parseTorFromSnapshot(current)
        if (!tor) {
          return { ok: false, state: getEgressState(), error: "Tor is not running." }
        }
        const proof = await operations.probeTorExit(tor.socksPort)
        if (isCancelled(token)) return cancelledOperation("tor")
        if (!proof.ok) {
          activeTor = undefined
          try {
            await operations.stopTor(egressOwner())
          } catch (error) {
            writeDiag(`[egress] test stop Tor failed: ${errorMessage(error)}`)
          }
          if (isCancelled(token)) return cancelledOperation("tor")
          setEgressSnapshot({
            mode: "tor",
            phase: "failed",
            step: "test",
            error: proof.error,
            retryable: true,
            ...historyFields(current),
          })
          return { ok: false, state: getEgressState(), error: proof.error }
        }
        if (activeTor) activeTor = { ...activeTor, exitIp: proof.ip }
        const updated = updateEgressSnapshot({
          ...current,
          phase: current.phase === "active" ? "active" : "ready",
          step: undefined,
          error: undefined,
          exitIp: proof.ip,
          verifiedAt: Date.now(),
          tor: current.tor ? { ...current.tor, exitIp: proof.ip } : current.tor,
        })
        const probe = target ? await probeTarget(target) : undefined
        if (isCancelled(token)) return cancelledOperation("tor")
        if (probe && !probe.ok) {
          return { ok: false, state: publicEgressState(updated), error: probe.error, probe }
        }
        return { ok: true, state: publicEgressState(updated), ...(probe ? { probe } : {}) }
      } catch (error) {
        if (isCancelled(token)) return cancelledOperation(fallbackMode)
        const message = errorMessage(error)
        const latest = getEgressSnapshot()
        const mode = latest.mode
        writeDiag(`[egress] test failed mode=${mode}: ${message}`)
        setEgressSnapshot({
          mode,
          phase: "failed",
          step: "test",
          error: message,
          retryable: true,
          installing: undefined,
          ...historyFields(initial.mode === mode ? initial : latest),
        })
        return { ok: false, state: getEgressState(), error: message }
      }
    },
    () => cancelledOperation(fallbackMode),
  )
}

function parseTorFromSnapshot(snapshot: EgressSnapshot):
  | { socksPort: number; controlPort: number; cookiePath: string; httpUrl?: string; httpPort?: number }
  | undefined {
  if (!snapshot.tor?.socksUrl) return undefined
  try {
    const url = new URL(snapshot.tor.socksUrl)
    const socksPort = Number(url.port)
    if (!socksPort || !snapshot.tor.controlPort) return undefined
    let httpUrl: string | undefined
    let httpPort: number | undefined
    if (snapshot.tor.httpUrl) {
      try {
        const parsed = new URL(snapshot.tor.httpUrl)
        const port = parsed.port ? Number(parsed.port) : undefined
        if (port && Number.isInteger(port) && port > 0 && port <= 65_535) {
          httpUrl = snapshot.tor.httpUrl
          httpPort = snapshot.tor.httpPort ?? port
        }
      } catch {
        /* missing bridge endpoint is tolerated for probes; rotation needs it */
      }
    }
    return {
      socksPort,
      controlPort: snapshot.tor.controlPort,
      cookiePath: join(torStateDir(egressOwner()), "tordata", "control_auth_cookie"),
      ...(httpUrl ? { httpUrl } : {}),
      ...(httpPort ? { httpPort } : {}),
    }
  } catch {
    return undefined
  }
}

function rotationFailure(
  mode: EgressMode,
  step: string,
  error: string,
  current: EgressSnapshot,
  steps: string[],
  extra: { retryAfterMs?: number; logTail?: string[]; ip_before?: string | null } = {},
): RotationOutcome {
  return {
    status: "failed",
    mode,
    ip_before: extra.ip_before ?? current.exitIp ?? null,
    ip_after: null,
    steps,
    step,
    error,
    retryAfterMs: extra.retryAfterMs,
    logTail: extra.logTail,
  }
}

export type RotateEgressOptions = {
  /** Manual rotations (Rotate now, reset) bypass the auto-rotate hourly cap. */
  readonly manual?: boolean
}

export async function rotateEgress(
  modeOverride?: EgressMode,
  options: RotateEgressOptions = {},
): Promise<RotationOutcome> {
  started = true
  const skipped = (steps: string[] = []): RotationOutcome => {
    const current = getEgressSnapshot()
    const mode = modeOverride ?? (current.mode === "direct" ? "warp" : current.mode)
    return rotationFailure(
      mode,
      "cancelled",
      "Rotation was cancelled because egress switched to Direct.",
      current,
      steps,
    )
  }
  return enqueue(
    async (token) => {
    const current = getEgressSnapshot()
    let mode: EgressMode = current.mode
    const steps: string[] = []
    if (isCancelled(token)) return skipped(steps)
    try {
      const settings = LarpcodeSettings.resolved()
      const warpProtocol = activeWarpProtocol ?? settings.warpProtocol
      // Prefer the tunnel that is actually live when the persisted file and the
      // snapshot disagree; otherwise a manual/auto rotation could stop the live
      // tunnel and start a different mode.
      const live =
        current.mode !== "direct" &&
        (current.phase === "ready" || current.phase === "active" || current.phase === "rotating")
      const requested = modeOverride ?? (live ? current.mode : settings.egress)
      mode = requested === "direct" ? "direct" : requested
      const manual = options.manual === true
      if (mode === "direct") {
        return rotationFailure("direct", "mode", "Direct mode has no tunnel to rotate.", current, steps)
      }
      if (modeOverride !== undefined && current.mode !== mode) {
        writeDiag(`[egress] rotate refused mode=${mode} active=${current.mode}`)
        return rotationFailure(
          mode,
          "mode-mismatch",
          `Cannot rotate ${badge(mode)} while the active egress mode is ${badge(current.mode)}.`,
          current,
          steps,
        )
      }
      if (mode === "warp") {
        const backoff = registrationBackoffRemaining(warpStateDir(egressOwner()))
        if (backoff > 0) {
          const minutes = Math.max(1, Math.ceil(backoff / 60_000))
          const registrar = warpProtocol === "masque" ? "usque register" : "wgcf register"
          const guidance =
            warpProtocol === "masque"
              ? "You can switch the WARP protocol to WireGuard in Network settings, or use Direct."
              : "You can use Tor or Direct."
          const outcome = rotationFailure(
            "warp",
            "register",
            `${registrar} is cooling down after Cloudflare rate limiting. Try again in ${minutes} min. ${guidance}`,
            current,
            [`registration_backoff remaining=${Math.ceil(backoff / 1000)}s`],
            { retryAfterMs: backoff },
          )
          const at = Date.now()
          logRotation({
            at,
            mode: "warp",
            status: "failed",
            ipBefore: current.exitIp ?? null,
            ipAfter: null,
            step: "register",
            error: outcome.error,
            retryAfterMs: backoff,
          })
          return outcome
        }
      }
      if (!manual) {
        const cap = settings.autoRotateMaxPerHour ?? 30
        const reservation = await reserveRotation(cap)
        if (isCancelled(token)) return skipped(steps)
        if (!reservation.ok) {
          const minutes = Math.max(1, Math.ceil(reservation.retryAfterMs / 60_000))
          const limitSteps = [`rate_limit used=${reservation.used} limit=${reservation.limit}`]
          const outcome = rotationFailure(
            mode,
            "rate-limit",
            `Rotation limit reached (${reservation.used}/${reservation.limit} in the last hour). Try again in ${minutes} min.`,
            current,
            limitSteps,
            { retryAfterMs: reservation.retryAfterMs },
          )
          const at = Date.now()
          logRotation({
            at,
            mode,
            status: "failed",
            ipBefore: current.exitIp ?? null,
            ipAfter: null,
            step: "rate-limit",
            error: outcome.error,
            retryAfterMs: reservation.retryAfterMs,
          })
          return outcome
        }
        steps.push(`cap used=${reservation.used}/${reservation.limit}`)
      }
    if (isCancelled(token)) return skipped(steps)
    markTunnelOperation(token)
    const label = badge(mode)
    updateEgressSnapshot((snap) => ({
      ...snap,
      mode,
      phase: "rotating",
      step: `Rotating ${label}`,
      error: undefined,
      installing: undefined,
    }))
    writeDiag(`[egress] rotate start mode=${mode}`)

    if (mode === "warp") {
      const rotate = warpProtocol === "masque" ? operations.rotateMasque : operations.rotateWarp
      const outcome = await rotate({
        owner: egressOwner(),
        ipBefore: current.exitIp ?? null,
        log: (line) => writeDiag(line),
        onInstalling: (info) => {
          if (isCancelled(token)) return
          updateEgressSnapshot((snap) => ({
            ...snap,
            installing: info,
            step: info ? `Installing ${info.name} ${info.version}` : snap.step,
          }))
        },
        cancelled: () => isCancelled(token),
        maxEndpointAttempts: WARP_ENDPOINT_ATTEMPTS,
      })
      if (isCancelled(token) || (outcome.status === "failed" && outcome.step === "cancelled")) {
        if (!supersededTunnelCleanup(token)) {
          const stop = warpProtocol === "masque" ? operations.stopMasque : operations.stopWarp
          activeWarp = undefined
          activeWarpProtocol = undefined
          try {
            await stop(egressOwner())
          } catch {
            /* cancelled rotation cleanup is best effort */
          }
        }
        return rotationFailure(
          "warp",
          "cancelled",
          "WARP rotation was cancelled because egress switched to Direct.",
          current,
          [...steps, ...outcome.steps],
          { ip_before: outcome.ip_before },
        )
      }
      const now = Date.now()
      if (outcome.status === "failed") {
        const failureError = withMasqueHint(warpProtocol, outcome.step, outcome.error)
        const kept = outcome.tunnel ?? (outcome.keptPrevious ? activeWarp : undefined)
        if (kept) {
          // The previous WARP connection survived a failed rotation; keep WARP
          // ready and report the rotation failure instead of dropping the tunnel.
          activeWarp = kept
          activeWarpProtocol = warpProtocol
          setEgressSnapshot({
            mode: "warp",
            phase: "ready",
            warp: warpSnapshotEndpoint(kept),
            exitIp: kept.exitIp || current.exitIp,
            step: undefined,
            error: failureError,
            retryable: undefined,
            installing: undefined,
            ...historyFields(current),
          })
        } else {
          activeWarp = undefined
          activeWarpProtocol = undefined
          setEgressSnapshot({
            mode: "warp",
            phase: "failed",
            step: outcome.step,
            error: failureError,
            retryable: true,
            installing: undefined,
            ...historyFields(current),
          })
        }
        logRotation({
          at: now,
          mode: "warp",
          status: "failed",
          ipBefore: outcome.ip_before ?? null,
          ipAfter: null,
          step: outcome.step,
          error: failureError,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        })
        return {
          status: "failed",
          mode: "warp",
          ip_before: outcome.ip_before ?? null,
          ip_after: null,
          steps: [...steps, ...outcome.steps],
          step: outcome.step,
          error: failureError,
          ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        }
      }
      activeWarp = outcome.tunnel
      activeWarpProtocol = warpProtocol
      const endpoint = outcome.tunnel ? warpSnapshotEndpoint(outcome.tunnel) : current.warp
      const ipAfter = outcome.ip_after ?? null
      setEgressSnapshot({
        mode: "warp",
        phase: "ready",
        warp: endpoint,
        exitIp: ipAfter ?? undefined,
        verifiedAt: now,
        rotatedAt: now,
        step: undefined,
        error: undefined,
        retryable: undefined,
        installing: undefined,
        ...historyFields(current),
      })
      logRotation({
        at: now,
        mode: "warp",
        status: outcome.status,
        ipBefore: outcome.ip_before,
        ipAfter,
      })
      return {
        status: outcome.status,
        mode: "warp",
        ip_before: outcome.ip_before,
        ip_after: ipAfter,
        steps: [...steps, ...outcome.steps],
      }
    }

    if (!activeTor) {
      const error = "Tor is not running. Enable Tor before rotating its circuit."
      const at = Date.now()
      setEgressSnapshot({
        mode: "tor",
        phase: "failed",
        step: "not-running",
        error,
        retryable: true,
        ...historyFields(current),
      })
      logRotation({ at, mode: "tor", status: "failed", ipBefore: current.exitIp ?? null, ipAfter: null, step: "not-running", error })
      return {
        status: "failed",
        mode: "tor",
        ip_before: current.exitIp ?? null,
        ip_after: null,
        steps,
        step: "not-running",
        error,
      }
    }
    const outcome = await operations.rotateTor({
      owner: egressOwner(),
      tunnel: activeTor,
      ipBefore: current.exitIp ?? null,
      log: (line) => writeDiag(line),
    })
    if (isCancelled(token)) return skipped([...steps, ...outcome.steps])
    const now = Date.now()
    if (outcome.status === "failed") {
      setEgressSnapshot({
        ...current,
        mode: "tor",
        phase: "failed",
        step: outcome.step,
        error: outcome.error,
        retryable: true,
      })
      logRotation({
        at: now,
        mode: "tor",
        status: "failed",
        ipBefore: outcome.ip_before ?? null,
        ipAfter: null,
        step: outcome.step,
        error: outcome.error,
      })
      return {
        status: "failed",
        mode: "tor",
        ip_before: outcome.ip_before ?? null,
        ip_after: null,
        steps: [...steps, ...outcome.steps],
        step: outcome.step,
        error: outcome.error,
      }
    }
    const ipAfter = outcome.ip_after
    if (ipAfter) activeTor = { ...activeTor, exitIp: ipAfter }
    setEgressSnapshot({
      mode: "tor",
      phase: "ready",
      tor: {
        socksUrl: activeTor.socksUrl,
        httpUrl: activeTor.httpUrl,
        httpPort: activeTor.httpPort,
        controlPort: activeTor.controlPort,
        exitIp: ipAfter ?? activeTor.exitIp,
      },
      exitIp: ipAfter ?? undefined,
      verifiedAt: now,
      rotatedAt: now,
      step: undefined,
      error: undefined,
      retryable: undefined,
      ...historyFields(current),
    })
    logRotation({ at: now, mode: "tor", status: outcome.status, ipBefore: outcome.ip_before, ipAfter })
    return {
      status: outcome.status,
      mode: "tor",
      ip_before: outcome.ip_before,
      ip_after: ipAfter,
      steps: [...steps, ...outcome.steps],
    }
    } catch (error) {
      if (isCancelled(token)) return skipped(steps)
      const message = errorMessage(error)
      const at = Date.now()
      writeDiag(`[egress] rotate failed mode=${mode}: ${message}`)
      if (mode === "direct") {
        return rotationFailure("direct", "rotate", message, current, steps)
      }
      if (mode === "warp") {
        activeWarp = undefined
        activeWarpProtocol = undefined
        setEgressSnapshot({
          mode: "warp",
          phase: "failed",
          step: "rotate",
          error: message,
          retryable: true,
          installing: undefined,
          ...historyFields(current),
        })
        logRotation({
          at,
          mode: "warp",
          status: "failed",
          ipBefore: current.exitIp ?? null,
          ipAfter: null,
          step: "rotate",
          error: message,
        })
        return rotationFailure("warp", "rotate", message, current, steps)
      }
      setEgressSnapshot({
        ...current,
        mode: "tor",
        phase: "failed",
        step: "rotate",
        error: message,
        retryable: true,
        installing: undefined,
      })
      logRotation({
        at,
        mode: "tor",
        status: "failed",
        ipBefore: current.exitIp ?? null,
        ipAfter: null,
        step: "rotate",
        error: message,
      })
      return rotationFailure("tor", "rotate", message, current, steps)
    }
    },
    () => skipped(),
  )
}

/** Called on server shutdown. Stops both children and clears proxy state. */
export async function shutdownEgressService(): Promise<void> {
  stopEgressWatchdog()
  preemptGeneration += 1
  cancelOperationTokens()
  try {
    await stopActive()
  } catch (error) {
    writeDiag(`[egress] shutdown stop failed: ${errorMessage(error)}`)
  }
  activeWarp = undefined
  activeWarpProtocol = undefined
  activeTor = undefined
  started = false
  setEgressSnapshot({ mode: "direct", phase: "off" })
}

/** Test seam: reset internal lifecycle state without touching processes. */
export function _resetEgressServiceForTests(overrides: EgressTestOverrides = {}): void {
  stopEgressWatchdog()
  ownerValue = undefined
  started = false
  activeWarp = undefined
  activeWarpProtocol = undefined
  activeTor = undefined
  queue = Promise.resolve()
  preemptGeneration += 1
  tunnelRequests = 0
  activeToken = undefined
  activeRun = undefined
  cancelOperationTokens()
  operationTokens.clear()
  watchdogFailures = 0
  watchdogMode = undefined
  watchdogRunning = false
  operations = { ...defaultOperations, ...overrides }
}
