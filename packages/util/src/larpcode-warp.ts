// App-scoped Cloudflare WARP tunnel management.
//
// The server's EgressService is the only owner: it registers a wgcf identity,
// generates a wireproxy config with loopback-only HTTP CONNECT + SOCKS5
// listeners and random credentials, starts wireproxy through the parent-death
// supervisor, waits for the WireGuard handshake in wireproxy's log, and proves
// readiness with a real trace through the proxy reporting warp=on + an exit IP.
// No external WARP daemon, TUN, admin rights, or system network changes are
// involved.

import { execFile } from "node:child_process"
import { createServer } from "node:net"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findWgcf, findWireproxy } from "./larpcode-dependencies.js"
import { installDependency } from "./larpcode-deps-install.js"
import { withoutProxyEnv } from "./larpcode-egress-env.js"
import { larpcodeDataDir, rawFetch, sleep, writeDiag } from "./larpcode-egress-state.js"
import { isBurnedIp } from "./larpcode-egress-history.js"
import {
  canonicalEgressIdentity,
  isIpv6EgressIdentity,
} from "./larpcode-egress-identity.js"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "./larpcode-egress-supervisor.js"
import { WGCF_VERSION, WIREPROXY_VERSION, missingAssetMessage, resolveAsset } from "./larpcode-egress-manifest.js"
import {
  DEFAULT_WARP_ENDPOINT,
  WARP_KEEPALIVE_SECS,
  chooseWarpEndpoint,
  classifyRegistrationFailure,
  clearRegistrationBackoff,
  noteRegistrationBackoff,
  registrationBackoffRemaining,
  tuneWarpProfile,
  validWarpEndpoint,
  warpEndpointPool,
  REGISTRATION_BACKOFF_MS,
} from "./larpcode-warp-pool.js"

export type WarpInstalling = { id: string; name: string; version: string }

export type WarpTunnel = {
  readonly dir: string
  readonly configPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly httpPort: number
  readonly socksPort?: number
  readonly healthPort?: number
  readonly username: string
  readonly password: string
  readonly httpUrl: string
  readonly socksUrl?: string
  readonly exitIp: string
}

export type WarpSetupResult =
  | { ok: true; tunnel: WarpTunnel }
  | { ok: false; step: string; error: string; retryAfterMs?: number; logTail?: string[] }

export type WarpRotationOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[]; tunnel?: WarpTunnel }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[]; tunnel?: WarpTunnel }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[]; tunnel?: WarpTunnel }
  | {
      status: "failed"
      step: string
      error: string
      ip_before?: string | null
      steps: string[]
      retryAfterMs?: number
      /** Present when the previous profile was restored and WARP is still on. */
      tunnel?: WarpTunnel
      /** True when the live tunnel was never stopped and is still on. */
      keptPrevious?: boolean
    }

export type WarpSetupOptions = {
  readonly owner?: string
  readonly freshIdentity?: boolean
  readonly skipDependencies?: boolean
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: WarpInstalling | undefined) => void
  readonly readyTimeoutMs?: number
  readonly traceTimeoutMs?: number
  readonly probeFetch?: typeof fetch
  /** Override the first WARP anycast endpoint (host:port) to try. */
  readonly endpoint?: string
  /** Maximum endpoint candidates to try before reporting failure. */
  readonly maxEndpointAttempts?: number
  /** Stop trying endpoints and clean up when the caller no longer wants this tunnel. */
  readonly cancelled?: () => boolean
}

const TRACE_TIMEOUT_MS = 15_000
const TUNNEL_DEADLINE_MS = 10_000
const HANDSHAKE_WAIT_MS = 5_500
const HANDSHAKE_UNANSWERED_AFTER_MS = 5_000
const IO_TIMEOUT_AFTER_MS = 7_000
const TRACE_VERIFY_TIMEOUT_MS = 10_000
const MAX_ENDPOINT_ATTEMPTS = 5
const PORT_TAKEN_RETRY_DELAY_MS = 500
const HANDSHAKE_RESPONSE_MARKER = "Received handshake response"
const HANDSHAKE_FAILED_MARKER = "Handshake did not complete"
const IO_TIMEOUT_MARKER = "i/o timeout"
const PORT_TAKEN_MARKERS = ["address already in use", "Only one usage of each socket address"] as const

function logTo(log: ((line: string) => void) | undefined, line: string): void {
  if (log) log(line)
  else writeDiag(line)
}

export function warpStateDir(owner = "default"): string {
  return join(larpcodeDataDir(), "egress", owner, "warp")
}

function run(
  binary: string,
  args: ReadonlyArray<string>,
  timeoutMs = 45_000,
): Promise<{ code: number; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        binary,
        [...args],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 2 * 1024 * 1024,
          encoding: "utf8",
          env: withoutProxyEnv(),
        },
        (error, stdout, stderr) => {
          const code =
            error === null
              ? 0
              : typeof (error as { code?: unknown }).code === "number"
                ? (error as { code: number }).code
                : 1
          resolve({
            code,
            stdout: String(stdout ?? "").trim(),
            stderr: String(stderr ?? "").trim(),
            error: error?.message,
          })
        },
      )
    } catch (error) {
      resolve({
        code: 1,
        stdout: "",
        stderr: "",
        error: error instanceof Error ? error.message : String(error),
      })
    }
  })
}

function clean(value: string): string {
  return value.replace(/\u001b\[[0-9;]*m/g, "").trim()
}

export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

async function pickDistinctPorts(count: number): Promise<number[]> {
  const ports = new Set<number>()
  const deadline = Date.now() + 10_000
  while (ports.size < count && Date.now() < deadline) {
    const port = await pickFreePort()
    if (port > 0) ports.add(port)
  }
  if (ports.size < count) throw new Error("could not allocate distinct loopback ports")
  return [...ports]
}

export function randomCredential(): string {
  return randomBytes(18).toString("base64url")
}

export function renderWireproxyConfig(options: {
  profilePath: string
  httpPort: number
  socksPort: number
  httpUsername: string
  httpPassword: string
  socksUsername: string
  socksPassword: string
}): string {
  return [
    `WGConfig = ${options.profilePath}`,
    "[http]",
    `BindAddress = 127.0.0.1:${options.httpPort}`,
    `Username = ${options.httpUsername}`,
    `Password = ${options.httpPassword}`,
    "[Socks5]",
    `BindAddress = 127.0.0.1:${options.socksPort}`,
    `Username = ${options.socksUsername}`,
    `Password = ${options.socksPassword}`,
    "",
  ].join("\n")
}

/** wireproxy flags for validating a generated config without starting a tunnel. */
export function wireproxyTestArgs(configPath: string): string[] {
  return ["-c", configPath, "-n"]
}

/** wireproxy flags for running the supervised userspace tunnel. */
export function wireproxyRunArgs(configPath: string, healthPort: number): string[] {
  return ["-c", configPath, "-i", `127.0.0.1:${healthPort}`]
}

export function parseTrace(text: string): { ip?: string; warp?: string } {
  let ip: string | undefined
  let warp: string | undefined
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("ip=")) ip = line.slice(3).trim()
    if (line.startsWith("warp=")) warp = line.slice(5).trim()
  }
  return { ip: ip || undefined, warp: warp || undefined }
}

export async function probeWarpReadyz(port: number, timeoutMs = 1_000, fetchImpl: typeof fetch = rawFetch()): Promise<boolean> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/readyz`, {
      proxy: false,
      signal: AbortSignal.timeout(timeoutMs),
    } as RequestInit)
    return response.status === 200
  } catch {
    return false
  }
}

export function warpHandshakeSeen(log: string): boolean {
  return log.includes(HANDSHAKE_RESPONSE_MARKER)
}

/** wireproxy logged a missed handshake and never received a response. */
export function warpHandshakeUnanswered(log: string): boolean {
  return log.includes(HANDSHAKE_FAILED_MARKER) && !warpHandshakeSeen(log)
}

/**
 * wireproxy logs "Handshake did not complete after 5 seconds" on the first
 * miss and then retries. Only treat that as unanswered once the grace window
 * has passed, otherwise the retry can never succeed.
 */
export function warpHandshakeTimedOut(log: string, elapsedMs: number): boolean {
  return elapsedMs > HANDSHAKE_UNANSWERED_AFTER_MS && warpHandshakeUnanswered(log)
}

/** wireproxy's own words when its HTTP/SOCKS port is held. */
export function portTaken(log: string): boolean {
  return PORT_TAKEN_MARKERS.some((marker) => log.includes(marker))
}

export type WarpTraceProbe =
  | { ok: true; ip: string; warpOn: true }
  | { ok: false; error: string; warp?: string; ip?: string }

function traceErrorMessage(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).trim().replace(/\.+$/, "")
  return message.length > 0 ? message : "unknown error"
}

function isTraceTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const name = (error as { name?: unknown }).name
  const message = (error as { message?: unknown }).message
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    (typeof message === "string" && /timed? ?out|timeout/i.test(message))
  )
}

export async function probeWarpTrace(
  proxyHttpUrl: string,
  timeoutMs = TRACE_TIMEOUT_MS,
  fetchImpl: typeof fetch = rawFetch(),
): Promise<WarpTraceProbe> {
  try {
    const response = await fetchImpl("https://www.cloudflare.com/cdn-cgi/trace", {
      proxy: proxyHttpUrl,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "cache-control": "no-cache" },
    } as RequestInit)
    if (!response.ok) return { ok: false, error: `trace returned HTTP ${response.status}` }
    const parsed = parseTrace(await response.text())
    if (parsed.warp !== "on") {
      return {
        ok: false,
        error: `Tunnel is up but Cloudflare reports warp=${parsed.warp ?? "unknown"}`,
        warp: parsed.warp,
        ip: parsed.ip,
      }
    }
    if (!parsed.ip) return { ok: false, error: "Tunnel trace did not report an exit IP", warp: parsed.warp }
    return { ok: true, ip: parsed.ip, warpOn: true }
  } catch (error) {
    if (isTraceTimeout(error)) return { ok: false, error: "trace probe timed out" }
    return { ok: false, error: `trace probe failed: ${traceErrorMessage(error)}` }
  }
}

/**
 * Retry the trace probe until it reports warp=on + an exit IP or the overall
 * timeout elapses. A route change can drop the first CONNECT while the tunnel
 * itself is still coming up, so readiness waits for a real successful trace.
 */
export async function waitForWarpTrace(
  proxyHttpUrl: string,
  timeoutMs = TRACE_VERIFY_TIMEOUT_MS,
  fetchImpl: typeof fetch = rawFetch(),
  options: { retryDelayMs?: number; attemptTimeoutMs?: number } = {},
): Promise<WarpTraceProbe> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 250)
  const attemptTimeoutMs = Math.max(100, options.attemptTimeoutMs ?? 4_000)
  let last: WarpTraceProbe = { ok: false, error: "trace probe timed out" }
  let first = true
  while (first || Date.now() < deadline) {
    first = false
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    last = await probeWarpTrace(proxyHttpUrl, Math.min(attemptTimeoutMs, remaining), fetchImpl)
    if (last.ok) return last
    if (Date.now() + retryDelayMs >= deadline) break
    await sleep(retryDelayMs)
  }
  return last
}

async function resolveDeps(
  options: WarpSetupOptions,
): Promise<{ ok: true; wireproxy: string; wgcf: string } | { ok: false; step: string; error: string }> {
  let wireproxy = findWireproxy()
  let wgcf = findWgcf()
  if (options.skipDependencies) {
    if (!wireproxy || !wgcf) {
      return {
        ok: false,
        step: "dependency",
        error: `Missing WARP dependency: wireproxy=${wireproxy ?? "missing"} wgcf=${wgcf ?? "missing"}`,
      }
    }
    return { ok: true, wireproxy, wgcf }
  }
  if (!wireproxy) {
    const asset = resolveAsset("wireproxy")
    if (!asset) return { ok: false, step: "dependency", error: missingAssetMessage("wireproxy") }
    options.onInstalling?.({ id: wireproxyAssetId(), name: "wireproxy", version: WIREPROXY_VERSION })
    try {
      const result = await installDependency("wireproxy")
      if (!result.ok) return { ok: false, step: "install-wireproxy", error: result.error }
      wireproxy = result.path
    } finally {
      options.onInstalling?.(undefined)
    }
  }
  if (!wgcf) {
    options.onInstalling?.({ id: wgcfAssetId(), name: "wgcf", version: WGCF_VERSION })
    try {
      const result = await installDependency("wgcf")
      if (!result.ok) return { ok: false, step: "install-wgcf", error: result.error }
      wgcf = result.path
    } finally {
      options.onInstalling?.(undefined)
    }
  }
  return { ok: true, wireproxy: wireproxy!, wgcf: wgcf! }
}

function wireproxyAssetId(): string {
  return "wireproxy"
}
function wgcfAssetId(): string {
  return "wgcf"
}

const ACCOUNT_FILE = "wgcf-account.toml"
const PROFILE_FILE = "wgcf-profile.conf"
const CACHED_PROFILE_FILE = "wgcf-profile.last-good.conf"
const ACTIVE_PROFILE_FILE = "wgcf-profile.active.conf"
const CONFIG_FILE = "wireproxy.conf"
const PID_FILE = "wireproxy.pid"
const LOG_FILE = "wireproxy.log"

type Failure = {
  readonly ok: false
  readonly step: string
  readonly error: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
  readonly retryable?: boolean
}

type ProfileCandidate = {
  readonly profileText: string
  readonly label: string
  readonly accountPath?: string
}

type TunnelDeps = { readonly wireproxy: string; readonly wgcf: string }

type FreshIdentity = {
  readonly ok: true
  readonly accountPath: string
  readonly profilePath: string
  readonly profileText: string
}

function tempIdentityPaths(dir: string, tag: string): { accountPath: string; profilePath: string } {
  return {
    accountPath: join(dir, `wgcf-account.${tag}.toml`),
    profilePath: join(dir, `wgcf-profile.${tag}.conf`),
  }
}

function cleanupTempIdentity(dir: string, tag: string): void {
  const paths = tempIdentityPaths(dir, tag)
  rmSync(paths.accountPath, { force: true })
  rmSync(paths.profilePath, { force: true })
}

function readProfileText(file: string): string | undefined {
  try {
    const text = readFileSync(file, "utf8")
    return text.trim().length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function profileEndpointFromText(text: string): string | undefined {
  const match = /^\s*Endpoint\s*=\s*(.+)$/mi.exec(text)
  const endpoint = match?.[1]?.trim()
  return endpoint && validWarpEndpoint(endpoint) ? endpoint : undefined
}

async function generateProfile(
  wgcfBin: string,
  accountPath: string,
  outProfilePath: string,
  log: (line: string) => void,
  endpoint?: string,
): Promise<{ ok: true; profileText: string } | Failure> {
  rmSync(outProfilePath, { force: true })
  log("[warp] wgcf generate")
  const generated = await run(
    wgcfBin,
    ["generate", "--config", accountPath, "--profile", outProfilePath, "--keepalive", String(WARP_KEEPALIVE_SECS)],
    45_000,
  )
  if (generated.code !== 0 || !existsSync(outProfilePath)) {
    const detail = clean(generated.stderr || generated.stdout || generated.error || "generate failed")
    log(`[warp] generate failed code=${generated.code} ${detail.slice(0, 300)}`)
    return { ok: false, step: "generate", error: `wgcf generate failed (${generated.code}): ${detail}` }
  }
  const profileText = tuneWarpProfile(readFileSync(outProfilePath, "utf8"), endpoint)
  writeFileSync(outProfilePath, profileText, { encoding: "utf8", mode: 0o600 })
  return { ok: true, profileText }
}

/** User-facing error for a failed `wgcf register`, distinguishing rate limits from HTTPS interception. */
export function wgcfRegisterFailureMessage(code: number, detail: string): string {
  const kind = classifyRegistrationFailure(detail)
  const hint =
    kind === "rate-limit"
      ? "Cloudflare is rate-limiting registrations; try again later, or use Tor or Direct."
      : kind === "https-interception"
        ? "The HTTPS registration request received a plain HTTP response, so a proxy, VPN, antivirus HTTPS scan, or captive portal is intercepting api.cloudflareclient.com. Disable HTTPS interception or complete the captive-portal login, then retry."
        : kind === "proxy"
          ? "The proxy connection to Cloudflare failed before reaching the API; check proxy/VPN settings, then retry or use Direct."
          : "Cloudflare did not report a rate limit; check the error above, retry, or use Tor or Direct."
  return `wgcf register failed (${code}): ${detail}. ${hint}`
}

/**
 * Register a fresh wgcf identity into temp files without touching the live
 * account/profile. The caller promotes the files only after a tunnel verifies,
 * so a failed registration leaves the previous working tunnel untouched.
 */
async function registerFreshIdentity(
  wgcfBin: string,
  dir: string,
  tag: string,
  log: (line: string) => void,
  endpoint?: string,
): Promise<FreshIdentity | Failure> {
  const paths = tempIdentityPaths(dir, tag)
  rmSync(paths.accountPath, { force: true })
  rmSync(paths.profilePath, { force: true })
  const backoff = registrationBackoffRemaining(dir)
  if (backoff > 0) {
    const minutes = Math.max(1, Math.ceil(backoff / 60_000))
    return {
      ok: false,
      step: "register",
      retryAfterMs: backoff,
      error: `wgcf register is cooling down after Cloudflare rate limiting. Try again in ${minutes} min, or use Tor or Direct.`,
    }
  }
  log("[warp] wgcf register")
  const registered = await run(wgcfBin, ["register", "--accept-tos", "--config", paths.accountPath], 45_000)
  if (registered.code !== 0) {
    const detail = clean(registered.stderr || registered.stdout || registered.error || "register failed")
    const kind = classifyRegistrationFailure(detail)
    if (kind === "rate-limit") noteRegistrationBackoff(dir, undefined, REGISTRATION_BACKOFF_MS, detail.slice(0, 200))
    log(`[warp] register failed kind=${kind} code=${registered.code} ${detail.slice(0, 300)}`)
    return {
      ok: false,
      step: "register",
      ...(kind === "rate-limit" ? { retryAfterMs: REGISTRATION_BACKOFF_MS } : {}),
      error: wgcfRegisterFailureMessage(registered.code, detail),
    }
  }
  clearRegistrationBackoff(dir)
  const generated = await generateProfile(wgcfBin, paths.accountPath, paths.profilePath, log, endpoint)
  if (!generated.ok) return generated
  return {
    ok: true,
    accountPath: paths.accountPath,
    profilePath: paths.profilePath,
    profileText: generated.profileText,
  }
}

/** Persist a verified profile (and its account, when freshly registered). */
function promoteProfile(dir: string, profileText: string, accountPath?: string): void {
  const profile = join(dir, PROFILE_FILE)
  const cached = join(dir, CACHED_PROFILE_FILE)
  const account = join(dir, ACCOUNT_FILE)
  try {
    writeFileSync(profile, profileText, { encoding: "utf8", mode: 0o600 })
    writeFileSync(cached, profileText, { encoding: "utf8", mode: 0o600 })
  } catch {
    /* the tunnel is already up from the active profile file; caching is best effort */
  }
  if (accountPath && accountPath !== account) {
    try {
      const accountText = readFileSync(accountPath, "utf8")
      writeFileSync(account, accountText, { encoding: "utf8", mode: 0o600 })
    } catch {
      /* best effort */
    }
  }
}

function warpEndpointCandidates(options: WarpSetupOptions, preferred: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const push = (value: string | undefined) => {
    const endpoint = value?.trim()
    if (!endpoint || !validWarpEndpoint(endpoint) || seen.has(endpoint)) return
    seen.add(endpoint)
    candidates.push(endpoint)
  }
  const pushSaved = (value: string | undefined) => {
    const endpoint = value?.trim()
    if (!endpoint || endpoint === DEFAULT_WARP_ENDPOINT) return
    push(endpoint)
  }
  push(options.endpoint)
  for (const endpoint of preferred) pushSaved(endpoint)
  push(chooseWarpEndpoint())
  for (const endpoint of warpEndpointPool()) push(endpoint)
  return candidates
}

function attemptLimit(options: WarpSetupOptions, desired: number): number {
  return Math.max(1, Math.min(desired, options.maxEndpointAttempts ?? desired))
}

/** Reset the per-attempt wireproxy log and return the byte offset for new lines. */
function resetAttemptLog(path: string): number {
  try {
    writeFileSync(path, "", { encoding: "utf8", mode: 0o600 })
    return 0
  } catch {
    try {
      return statSync(path).size
    } catch {
      return 0
    }
  }
}

function readLogSince(path: string, offset: number): string {
  try {
    const raw = readFileSync(path)
    return raw.subarray(Math.min(offset, raw.length)).toString("utf8")
  } catch {
    return ""
  }
}

type HandshakeWait =
  | { readonly kind: "seen"; readonly startedAt: number }
  | { readonly kind: "cancelled" }
  | { readonly kind: "exited" | "unanswered" | "timeout"; readonly tail: string[] }

async function waitForWarpHandshake(
  pidFile: string,
  logPath: string,
  logOffset: number,
  overallTimeoutMs: number,
  cancelled?: () => boolean,
): Promise<HandshakeWait> {
  const startedAt = Date.now()
  const overallDeadline = startedAt + overallTimeoutMs
  const handshakeDeadline = startedAt + Math.min(HANDSHAKE_WAIT_MS, overallTimeoutMs)
  while (Date.now() < overallDeadline) {
    if (cancelled?.()) return { kind: "cancelled" }
    const pidRecord = readPidRecord(pidFile)
    if (pidRecord && pidRecord.childPid > 0 && !isAlive(pidRecord.childPid)) {
      return { kind: "exited", tail: tailLogLines(logPath, 5) }
    }
    const logText = readLogSince(logPath, logOffset)
    if (warpHandshakeSeen(logText)) return { kind: "seen", startedAt }
    const elapsed = Date.now() - startedAt
    if (warpHandshakeTimedOut(logText, elapsed)) return { kind: "unanswered", tail: tailLogLines(logPath, 5) }
    if (elapsed > IO_TIMEOUT_AFTER_MS && logText.includes(IO_TIMEOUT_MARKER)) {
      return { kind: "unanswered", tail: tailLogLines(logPath, 5) }
    }
    if (Date.now() >= handshakeDeadline) return { kind: "timeout", tail: tailLogLines(logPath, 5) }
    await sleep(100)
  }
  return { kind: "timeout", tail: tailLogLines(logPath, 5) }
}

async function tryProfileEndpoints(
  deps: TunnelDeps,
  options: WarpSetupOptions,
  dir: string,
  candidates: readonly string[],
  profile: ProfileCandidate,
  limit: number,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
  const { wireproxy } = deps
  const pidFile = join(dir, PID_FILE)
  const logPath = join(dir, LOG_FILE)
  const configPath = join(dir, CONFIG_FILE)
  const attemptProfilePath = join(dir, ACTIVE_PROFILE_FILE)
  const endpoints = candidates.slice(0, attemptLimit(options, limit))
  const fetchImpl = options.probeFetch ?? rawFetch()
  const overallTimeoutMs = Math.max(250, options.readyTimeoutMs ?? TUNNEL_DEADLINE_MS)
  const traceTimeoutMs = options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS
  let lastFailure: Failure = { ok: false, step: "setup", error: "WARP setup failed", retryable: true }

  for (let attempt = 0; attempt < endpoints.length; attempt++) {
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
    }
    const endpoint = endpoints[attempt]!
    log(`[warp] endpoint=${endpoint} attempt=${attempt + 1}/${endpoints.length} profile=${profile.label}`)
    await stopSupervisedPid(pidFile)
    const tunedProfile = tuneWarpProfile(profile.profileText, endpoint)
    try {
      writeFileSync(attemptProfilePath, tunedProfile, { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      const message = `could not prepare WARP profile: ${error instanceof Error ? error.message : String(error)}`
      log(`[warp] profile: ${message}`)
      return { ok: false, step: "profile", error: message }
    }

    try {
      const [httpPort, socksPort, healthPort] = await pickDistinctPorts(3)
      const httpUsername = randomCredential()
      const httpPassword = randomCredential()
      const socksUsername = randomCredential()
      const socksPassword = randomCredential()
      writeFileSync(
        configPath,
        renderWireproxyConfig({
          profilePath: attemptProfilePath,
          httpPort: httpPort!,
          socksPort: socksPort!,
          httpUsername,
          httpPassword,
          socksUsername,
          socksPassword,
        }),
        { encoding: "utf8", mode: 0o600 },
      )

      const tested = await run(wireproxy, wireproxyTestArgs(configPath), 15_000)
      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      if (tested.code !== 0) {
        const detail = clean(tested.stderr || tested.stdout || tested.error || "config test failed")
        log(`[warp] config test failed: ${detail.slice(0, 300)}`)
        return { ok: false, step: "config-test", error: `wireproxy config test failed (${tested.code}): ${detail}` }
      }

      const spec: SupervisorSpec = {
        kind: "warp",
        binary: wireproxy,
        args: wireproxyRunArgs(configPath, healthPort!),
        configPath,
        parentPid: process.pid,
        pidFile,
        logPath,
      }

      let handshakeStarted = 0
      let handshakeSeen = false
      let activeLogOffset = 0
      for (let spawnAttempt = 0; spawnAttempt < 2; spawnAttempt++) {
        rmSync(pidFile, { force: true })
        const logOffset = resetAttemptLog(logPath)
        try {
          spawnSupervisor(spec)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log(`[warp] start threw: ${message}`)
          return { ok: false, step: "start", error: message }
        }
        const wait = await waitForWarpHandshake(pidFile, logPath, logOffset, overallTimeoutMs, options.cancelled)
        if (wait.kind === "cancelled") {
          await stopSupervisedPid(pidFile)
          return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
        }
        if (wait.kind === "seen") {
          handshakeStarted = wait.startedAt
          handshakeSeen = true
          activeLogOffset = logOffset
          break
        }
        const tail = wait.tail
        const portHeld = portTaken(tail.join("\n"))
        await stopSupervisedPid(pidFile)
        if (wait.kind === "exited" && portHeld && spawnAttempt === 0) {
          log("[warp] local listener port was taken, retrying once")
          await sleep(PORT_TAKEN_RETRY_DELAY_MS)
          continue
        }
        lastFailure = {
          ok: false,
          step: "handshake",
          retryable: !(wait.kind === "exited" && portHeld),
          error:
            wait.kind === "exited"
              ? portHeld
                ? `WARP local listener port is in use by another program${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
                : `wireproxy exited before completing the WARP handshake${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
              : `WARP handshake did not complete on ${endpoint}${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] ${lastFailure.error}`)
        break
      }
      if (!handshakeSeen) {
        if (lastFailure.retryable === false) return lastFailure
        continue
      }

      const overallDeadline = handshakeStarted + overallTimeoutMs
      let ready = false
      while (Date.now() < overallDeadline) {
        if (options.cancelled?.()) {
          await stopSupervisedPid(pidFile)
          return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
        }
        const remaining = overallDeadline - Date.now()
        if (await probeWarpReadyz(healthPort!, Math.max(100, Math.min(800, remaining)), fetchImpl)) {
          ready = true
          break
        }
        const elapsed = Date.now() - handshakeStarted
        const logText = readLogSince(logPath, activeLogOffset)
        if (elapsed > IO_TIMEOUT_AFTER_MS && logText.includes(IO_TIMEOUT_MARKER)) break
        await sleep(150)
      }
      if (!ready) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: "ready",
          error: `WARP tunnel did not become ready on ${endpoint}${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] ${lastFailure.error}`)
        continue
      }

      const httpUrl = `http://${encodeURIComponent(httpUsername)}:${encodeURIComponent(httpPassword)}@127.0.0.1:${httpPort}`
      const socksUrl = `socks5://${encodeURIComponent(socksUsername)}:${encodeURIComponent(socksPassword)}@127.0.0.1:${socksPort}`
      const trace = await waitForWarpTrace(httpUrl, traceTimeoutMs, fetchImpl)
      if (!trace.ok) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: "trace",
          error: trace.error,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] trace failed endpoint=${endpoint}: ${trace.error}`)
        continue
      }

      if (options.cancelled?.()) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "cancelled", error: "WARP setup was cancelled", retryable: true }
      }
      const rejection = reject?.(trace.ip)
      if (rejection) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        lastFailure = {
          ok: false,
          step: rejection.step,
          error: rejection.error,
          retryable: true,
          ...(tail.length > 0 ? { logTail: tail } : {}),
        }
        log(`[warp] rejected ip=${trace.ip} endpoint=${endpoint} step=${rejection.step}: ${rejection.error}`)
        continue
      }

      promoteProfile(dir, tunedProfile, profile.accountPath)
      log(`[warp] ready ip=${trace.ip} endpoint=${endpoint}`)
      return {
        ok: true,
        tunnel: {
          dir,
          configPath,
          pidFile,
          logPath,
          httpPort: httpPort!,
          socksPort: socksPort!,
          healthPort: healthPort!,
          username: `${httpUsername}:${httpPassword}`,
          password: httpPassword,
          httpUrl,
          socksUrl,
          exitIp: trace.ip,
        },
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`[warp] attempt threw: ${message}`)
      await stopSupervisedPid(pidFile)
      lastFailure = { ok: false, step: "setup", error: message, retryable: true }
      continue
    }
  }
  await stopSupervisedPid(pidFile)
  return lastFailure
}

export async function setupWarp(options: WarpSetupOptions = {}): Promise<WarpSetupResult> {
  const log = (line: string) => logTo(options.log, line)
  const dir = warpStateDir(options.owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, PID_FILE)
  cleanupStalePid(pidFile, dir)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)

  const deps = await resolveDeps(options)
  if (!deps.ok) return deps
  const cancelledResult = (): WarpSetupResult => ({
    ok: false,
    step: "cancelled",
    error: "WARP setup was cancelled",
  })
  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledResult()
  }
  const { wgcf } = deps

  const profilePath = join(dir, PROFILE_FILE)
  const accountPath = join(dir, ACCOUNT_FILE)
  const cachedProfilePath = join(dir, CACHED_PROFILE_FILE)
  const savedProfile = readProfileText(profilePath)
  const cachedProfile = readProfileText(cachedProfilePath)
  const preferredEndpoint =
    (savedProfile ? profileEndpointFromText(savedProfile) : undefined) ??
    (cachedProfile ? profileEndpointFromText(cachedProfile) : undefined)
  const candidates = warpEndpointCandidates(options, [preferredEndpoint])

  let existing: ProfileCandidate | undefined
  if (options.freshIdentity !== true) {
    if (savedProfile && existsSync(accountPath)) {
      existing = { profileText: savedProfile, label: "saved", accountPath }
    } else if (cachedProfile) {
      existing = { profileText: cachedProfile, label: "cached" }
    } else if (existsSync(accountPath)) {
      const tag = "regen"
      const paths = tempIdentityPaths(dir, tag)
      const generated = await generateProfile(wgcf, accountPath, paths.profilePath, log, preferredEndpoint)
      cleanupTempIdentity(dir, tag)
      if (generated.ok) existing = { profileText: generated.profileText, label: "regenerated", accountPath }
    }
  }

  let firstFailure: Failure | undefined
  if (existing) {
    const result = await tryProfileEndpoints(deps, options, dir, candidates, existing, MAX_ENDPOINT_ATTEMPTS, log)
    if (result.ok) return { ok: true, tunnel: result.tunnel }
    firstFailure = result
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledResult()
    }
  }

  const fresh = await registerFreshIdentity(wgcf, dir, "fresh", log, preferredEndpoint)
  if (fresh.ok) {
    try {
      const result = await tryProfileEndpoints(
        deps,
        options,
        dir,
        candidates,
        { profileText: fresh.profileText, label: "fresh", accountPath: fresh.accountPath },
        MAX_ENDPOINT_ATTEMPTS,
        log,
      )
      if (result.ok) return { ok: true, tunnel: result.tunnel }
      if (!firstFailure) firstFailure = result
    } finally {
      cleanupTempIdentity(dir, "fresh")
    }
  } else if (!existing) {
    await stopSupervisedPid(pidFile)
    if (options.cancelled?.()) return cancelledResult()
    return {
      ok: false,
      step: fresh.step,
      error: fresh.error,
      ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
    }
  }

  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledResult()
  }

  if (existing && candidates.length > attemptLimit(options, MAX_ENDPOINT_ATTEMPTS)) {
    const result = await tryProfileEndpoints(
      deps,
      options,
      dir,
      candidates,
      existing,
      Math.min(candidates.length, MAX_ENDPOINT_ATTEMPTS * 2),
      log,
    )
    if (result.ok) return { ok: true, tunnel: result.tunnel }
    if (!firstFailure) firstFailure = result
  }

  await stopSupervisedPid(pidFile)
  const failure = firstFailure ?? { ok: false, step: "setup", error: "WARP setup failed" }
  return {
    ok: false,
    step: failure.step,
    error: failure.error,
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
    ...(failure.logTail && failure.logTail.length > 0 ? { logTail: failure.logTail } : {}),
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function stopWarp(owner = "default"): Promise<void> {
  const dir = warpStateDir(owner)
  const pidFile = join(dir, PID_FILE)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  writeDiag(`[warp] stopped owner=${owner}`)
}

export type WarpRotationOptions = WarpSetupOptions & {
  /** Current exit IP before rotation, when the current tunnel is verified. */
  readonly ipBefore?: string | null
  /** Extra identities to reject in addition to the current and burned ones. */
  readonly rejectIdentities?: ReadonlyArray<string>
}

export type WarpRotationStatus = "rotated" | "same_ip" | "unverified"

export type WarpIdentityRejection = {
  readonly step: "same-ip" | "burned"
  readonly error: string
}

/**
 * Reject a candidate WARP exit identity when it is the same canonical identity
 * as the previous one (including another address in the same IPv6 /64) or a
 * burned identity. Burned IPv6 /64 prefixes stay rejected until the daily reset.
 */
export function warpIdentityRejection(
  ipBefore: string | null | undefined,
  ipAfter: string | null | undefined,
  options: { readonly rejectIdentities?: ReadonlyArray<string>; readonly now?: number } = {},
): WarpIdentityRejection | undefined {
  const after = canonicalEgressIdentity(ipAfter)
  if (!after) return undefined
  const before = canonicalEgressIdentity(ipBefore)
  if (before && before === after) {
    const scope = isIpv6EgressIdentity(after) ? "IPv6 /64 prefix" : "address"
    return {
      step: "same-ip",
      error: `WARP returned the same egress ${scope} (${after}) as before rotation.`,
    }
  }
  const rejected = (options.rejectIdentities ?? []).some((value) => canonicalEgressIdentity(value) === after)
  if (rejected || isBurnedIp(after, options.now)) {
    const scope = isIpv6EgressIdentity(after) ? "IPv6 /64 prefix" : "address"
    const reset = isIpv6EgressIdentity(after) ? " until the daily reset (~01:05 UTC)" : ""
    return {
      step: "burned",
      error: `WARP returned a burned egress ${scope} (${after})${reset}.`,
    }
  }
  return undefined
}

/** Classify a completed WARP setup by comparing the verified exit identities. */
export function warpRotationStatus(
  ipBefore: string | null | undefined,
  ipAfter: string | null | undefined,
): WarpRotationStatus {
  if (!ipAfter || !ipBefore) return "unverified"
  const before = canonicalEgressIdentity(ipBefore)
  const after = canonicalEgressIdentity(ipAfter)
  if (!before || !after) return ipBefore === ipAfter ? "same_ip" : "rotated"
  return before === after ? "same_ip" : "rotated"
}

function rotationResult(ipBefore: string | null, tunnel: WarpTunnel, steps: string[]): WarpRotationOutcome {
  const ipAfter = tunnel.exitIp
  steps.push(`ip_after=${ipAfter}`)
  const status = warpRotationStatus(ipBefore, ipAfter)
  if (status === "unverified") return { status, ip_before: ipBefore, ip_after: ipAfter || null, steps, tunnel }
  if (status === "same_ip") {
    return { status, ip: ipAfter, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
  }
  return { status, ip_before: ipBefore!, ip_after: ipAfter, steps, tunnel }
}

/**
 * Decide the rotation outcome after the previous profile was restored. A
 * restored tunnel that landed on a different, non-burned identity counts as a
 * successful rotation; otherwise WARP stays on the previous connection and
 * reports why no fresh address was available.
 */
export function restoredWarpRotation(
  ipBefore: string | null,
  tunnel: WarpTunnel,
  failure: { readonly step: string; readonly error: string } | undefined,
  retryAfterMs: number | undefined,
  steps: string[],
  rejection: WarpIdentityRejection | undefined,
): WarpRotationOutcome {
  steps.push(`previous restored ip=${tunnel.exitIp}`)
  if (!rejection) {
    steps.push("previous profile has a fresh identity")
    return rotationResult(ipBefore, tunnel, steps)
  }
  const finalFailure = failure ?? { step: "setup", error: "WARP rotation failed" }
  return {
    status: "failed",
    step: finalFailure.step,
    error: `Could not get a new WARP address (${finalFailure.error}). The previous WARP connection is still on.`,
    ip_before: ipBefore,
    steps,
    tunnel,
    keptPrevious: true,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  }
}

export async function rotateWarp(options: WarpRotationOptions = {}): Promise<WarpRotationOutcome> {
  const log = (line: string) => logTo(options.log, line)
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    log(`[warp] ${line}`)
  }
  const dir = warpStateDir(options.owner)
  const pidFile = join(dir, PID_FILE)
  const profilePath = join(dir, PROFILE_FILE)
  const accountPath = join(dir, ACCOUNT_FILE)
  const cachedProfilePath = join(dir, CACHED_PROFILE_FILE)
  const hadLiveTunnel = (() => {
    const record = readPidRecord(pidFile)
    return record !== undefined && record.childPid > 0 && isAlive(record.childPid)
  })()

  let ipBefore = options.ipBefore ?? null
  if (ipBefore === null && existsSync(pidFile)) {
    const record = readPidRecord(pidFile)
    const configPath = join(dir, CONFIG_FILE)
    if (record && existsSync(configPath)) {
      const parsed = parseConfig(configPath)
      if (parsed) {
        const trace = await waitForWarpTrace(
          `http://${parsed.httpUser}:${parsed.httpPass}@127.0.0.1:${parsed.httpPort}`,
          options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS,
          options.probeFetch ?? rawFetch(),
        )
        if (trace.ok) ipBefore = trace.ip
      }
    }
  }
  step(`ip_before=${ipBefore ?? "unknown"}`)

  const deps = await resolveDeps(options)
  if (!deps.ok) {
    step(`setup failed step=${deps.step} error=${deps.error}`)
    return {
      status: "failed",
      step: deps.step,
      error: deps.error,
      ip_before: ipBefore,
      steps,
      ...(hadLiveTunnel ? { keptPrevious: true } : {}),
    }
  }
  const cancelledOutcome = (keptPrevious = false): WarpRotationOutcome => ({
    status: "failed",
    step: "cancelled",
    error: "WARP rotation was cancelled",
    ip_before: ipBefore,
    steps,
    ...(hadLiveTunnel && keptPrevious ? { keptPrevious: true } : {}),
  })
  if (options.cancelled?.()) return cancelledOutcome(true)
  const { wgcf } = deps

  const savedProfile = readProfileText(profilePath)
  const cachedProfile = readProfileText(cachedProfilePath)
  const previous: ProfileCandidate | undefined =
    savedProfile && existsSync(accountPath)
      ? { profileText: savedProfile, label: "previous", accountPath }
      : cachedProfile
        ? { profileText: cachedProfile, label: "cached" }
        : savedProfile
          ? { profileText: savedProfile, label: "previous" }
          : undefined
  const preferredEndpoint =
    (previous ? profileEndpointFromText(previous.profileText) : undefined) ??
    (savedProfile ? profileEndpointFromText(savedProfile) : undefined) ??
    (cachedProfile ? profileEndpointFromText(cachedProfile) : undefined)
  // Keep the saved endpoint first when restoring a working profile, but let
  // rotation start with a randomized Anycast endpoint (Cloudflare's Anycast
  // still routes it to the nearest colo) instead of pinning the same ingress
  // endpoint on every hop.
  const restoreCandidates = warpEndpointCandidates(options, [preferredEndpoint])
  const rotationCandidates = warpEndpointCandidates(options, [])
  const rejectIdentity = (ip: string) =>
    warpIdentityRejection(ipBefore, ip, { rejectIdentities: options.rejectIdentities })

  // Register BEFORE stopping the live tunnel or replacing the saved profile:
  // a 429 or outage keeps the working tunnel alive instead of dropping WARP.
  step("register fresh wgcf identity")
  const fresh = await registerFreshIdentity(wgcf, dir, "fresh", log, preferredEndpoint)
  if (options.cancelled?.()) {
    cleanupTempIdentity(dir, "fresh")
    return cancelledOutcome(true)
  }
  if (!fresh.ok) {
    step(`register failed step=${fresh.step} error=${fresh.error}`)
    return {
      status: "failed",
      step: fresh.step,
      error: fresh.error,
      ip_before: ipBefore,
      steps,
      ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
      ...(hadLiveTunnel ? { keptPrevious: true } : {}),
    }
  }

  let firstFailure: Failure | undefined
  let identityFailure: Failure | undefined
  let retryAfterMs: number | undefined
  const isIdentityFailure = (failure: Failure) => failure.step === "same-ip" || failure.step === "burned"
  try {
    step("stop current tunnel")
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    if (options.cancelled?.()) return cancelledOutcome()

    const freshResult = await tryProfileEndpoints(
      deps,
      options,
      dir,
      rotationCandidates,
      { profileText: fresh.profileText, label: "fresh", accountPath: fresh.accountPath },
      MAX_ENDPOINT_ATTEMPTS,
      log,
      rejectIdentity,
    )
    if (freshResult.ok) return rotationResult(ipBefore, freshResult.tunnel, steps)
    if (freshResult.step === "cancelled" || options.cancelled?.()) return cancelledOutcome()
    firstFailure = freshResult
    if (isIdentityFailure(freshResult)) identityFailure = freshResult
    step(`fresh profile failed step=${freshResult.step} error=${freshResult.error}`)

    step("register backup wgcf identity")
    const backup = await registerFreshIdentity(wgcf, dir, "backup", log, preferredEndpoint)
    if (options.cancelled?.()) {
      cleanupTempIdentity(dir, "backup")
      return cancelledOutcome()
    }
    if (backup.ok) {
      try {
        const backupResult = await tryProfileEndpoints(
          deps,
          options,
          dir,
          rotationCandidates,
          { profileText: backup.profileText, label: "backup", accountPath: backup.accountPath },
          MAX_ENDPOINT_ATTEMPTS,
          log,
          rejectIdentity,
        )
        if (backupResult.ok) return rotationResult(ipBefore, backupResult.tunnel, steps)
        if (backupResult.step === "cancelled" || options.cancelled?.()) return cancelledOutcome()
        if (isIdentityFailure(backupResult)) identityFailure ??= backupResult
        if (backupResult.retryAfterMs !== undefined) retryAfterMs = backupResult.retryAfterMs
        step(`backup profile failed step=${backupResult.step} error=${backupResult.error}`)
      } finally {
        cleanupTempIdentity(dir, "backup")
      }
    } else {
      if (backup.retryAfterMs !== undefined) retryAfterMs = backup.retryAfterMs
      step(`backup register failed step=${backup.step} error=${backup.error}`)
    }

    if (options.cancelled?.()) return cancelledOutcome()
    if (previous) {
      step("restore previous profile")
      const restored = await tryProfileEndpoints(deps, options, dir, restoreCandidates, previous, 3, log)
      if (restored.ok) {
        const restoredRejection = rejectIdentity(restored.tunnel.exitIp)
        return restoredWarpRotation(
          ipBefore,
          restored.tunnel,
          identityFailure ?? firstFailure,
          retryAfterMs,
          steps,
          restoredRejection,
        )
      }
      if (restored.step === "cancelled" || options.cancelled?.()) return cancelledOutcome()
      if (restored.retryAfterMs !== undefined) retryAfterMs ??= restored.retryAfterMs
      step(`previous profile failed step=${restored.step} error=${restored.error}`)
    }
  } finally {
    cleanupTempIdentity(dir, "fresh")
  }

  await stopSupervisedPid(pidFile)
  const failure = identityFailure ?? firstFailure
  const retry = retryAfterMs ?? failure?.retryAfterMs ?? firstFailure?.retryAfterMs
  return {
    status: "failed",
    step: failure?.step ?? "setup",
    error: failure?.error ?? "WARP rotation failed",
    ip_before: ipBefore,
    steps,
    ...(retry !== undefined ? { retryAfterMs: retry } : {}),
  }
}

function parseConfig(path: string):
  | { httpPort: number; httpUser: string; httpPass: string; socksPort: number }
  | undefined {
  try {
    const text = readFileSync(path, "utf8")
    const section = (name: string) => {
      const re = new RegExp(`\\[${name}\\]\\s*([\\s\\S]*?)(?=\\n\\[|$)`)
      return re.exec(text)?.[1] ?? ""
    }
    const value = (block: string, key: string) =>
      new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, "m").exec(block)?.[1]?.trim()
    const http = section("http")
    const socks = section("Socks5")
    const httpPort = Number(value(http, "BindAddress")?.split(":")[1])
    const socksPort = Number(value(socks, "BindAddress")?.split(":")[1])
    const httpUser = value(http, "Username")
    const httpPass = value(http, "Password")
    if (!httpPort || !socksPort || !httpUser || !httpPass) return undefined
    return { httpPort, httpUser, httpPass, socksPort }
  } catch {
    return undefined
  }
}

export const WARP_VERSIONS = { wireproxy: WIREPROXY_VERSION, wgcf: WGCF_VERSION } as const
