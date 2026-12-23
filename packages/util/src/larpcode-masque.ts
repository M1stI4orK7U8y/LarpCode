// App-scoped Cloudflare WARP MASQUE tunnel management via the pinned `usque`
// sidecar. EgressService owns the lifecycle: register an app-scoped usque
// config, run `usque l4-http-proxy` on loopback with random credentials through
// the parent-death supervisor, and prove readiness with an authenticated HTTPS
// trace through the proxy reporting warp=on + an exit IP. No system WARP
// daemon, TUN, admin rights, or system network changes are involved.
//
// MASQUE exits use Cloudflare's IPv6 /64 identities, so rotation reuses the
// same canonical identity rejection, burned-address, backoff, and cancellation
// rules as the WireGuard path. The proxy carries HTTPS CONNECT only.

import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findUsque } from "./larpcode-dependencies.js"
import { installDependency } from "./larpcode-deps-install.js"
import { withoutProxyEnv } from "./larpcode-egress-env.js"
import { rawFetch, sleep, writeDiag } from "./larpcode-egress-state.js"
import { missingAssetMessage, resolveAsset, USQUE_VERSION } from "./larpcode-egress-manifest.js"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "./larpcode-egress-supervisor.js"
import {
  pickFreePort,
  randomCredential,
  restoredWarpRotation,
  waitForWarpTrace,
  warpIdentityRejection,
  warpRotationStatus,
  warpStateDir,
  type WarpIdentityRejection,
  type WarpRotationOptions,
  type WarpRotationOutcome,
  type WarpSetupOptions,
  type WarpSetupResult,
  type WarpTunnel,
} from "./larpcode-warp.js"
import {
  classifyRegistrationFailure,
  clearRegistrationBackoff,
  noteRegistrationBackoff,
  registrationBackoffRemaining,
  REGISTRATION_BACKOFF_MS,
} from "./larpcode-warp-pool.js"

const CONFIG_FILE = "usque-config.json"
const CACHED_CONFIG_FILE = "usque-config.last-good.json"
const PID_FILE = "usque.pid"
const LOG_FILE = "usque.log"
const LISTENER_MARKER = "L4 HTTP proxy listening on"
const TRACE_VERIFY_TIMEOUT_MS = 10_000
const READY_TIMEOUT_MS = 10_000

type Failure = {
  readonly ok: false
  readonly step: string
  readonly error: string
  readonly retryAfterMs?: number
  readonly logTail?: string[]
  readonly retryable?: boolean
}

function logTo(log: ((line: string) => void) | undefined, line: string): void {
  if (log) log(line)
  else writeDiag(line)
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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function masqueConfigPath(owner = "default"): string {
  return join(warpStateDir(owner), CONFIG_FILE)
}

/** usque flags for registering a fresh app-scoped identity into `configPath`. */
export function usqueRegisterArgs(configPath: string): string[] {
  return ["register", "--accept-tos", "--config", configPath]
}

/** usque flags for the supervised loopback HTTP CONNECT proxy. */
export function usqueProxyArgs(options: {
  readonly configPath: string
  readonly port: number
  readonly username: string
  readonly password: string
}): string[] {
  return [
    "l4-http-proxy",
    "--config",
    options.configPath,
    "--bind",
    "127.0.0.1",
    "--port",
    String(options.port),
    "--username",
    options.username,
    "--password",
    options.password,
  ]
}

/** Whether the supervised usque proxy logged that its loopback listener is up. */
export function usqueListenerReady(log: string): boolean {
  return log.includes(LISTENER_MARKER)
}

function tempConfigPath(dir: string, tag: string): string {
  return join(dir, `usque-config.${tag}.json`)
}

function readConfigText(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8")
    return text.trim().length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function promoteConfig(dir: string, configPath: string): void {
  const text = readConfigText(configPath)
  if (!text) return
  for (const name of [CONFIG_FILE, CACHED_CONFIG_FILE]) {
    try {
      writeFileSync(join(dir, name), text, { encoding: "utf8", mode: 0o600 })
    } catch {
      /* the tunnel is already up from the active config file; caching is best effort */
    }
  }
}

async function resolveDeps(
  options: WarpSetupOptions,
): Promise<{ ok: true; usque: string } | { ok: false; step: string; error: string }> {
  let usque = findUsque()
  if (options.skipDependencies) {
    if (!usque) {
      return { ok: false, step: "dependency", error: `Missing WARP MASQUE dependency: usque=missing` }
    }
    return { ok: true, usque }
  }
  if (!usque) {
    const asset = resolveAsset("usque")
    if (!asset) return { ok: false, step: "dependency", error: missingAssetMessage("usque") }
    options.onInstalling?.({ id: "usque", name: "usque", version: USQUE_VERSION })
    try {
      const result = await installDependency("usque")
      if (!result.ok) return { ok: false, step: "install-usque", error: result.error }
      usque = result.path
    } finally {
      options.onInstalling?.(undefined)
    }
  }
  return { ok: true, usque }
}

/** User-facing error for a failed `usque register`, distinguishing rate limits from HTTPS interception. */
export function usqueRegisterFailureMessage(code: number, detail: string): string {
  const kind = classifyRegistrationFailure(detail)
  const hint =
    kind === "rate-limit"
      ? "Cloudflare is rate-limiting registrations; try again later, switch the WARP protocol to WireGuard, or use Direct."
      : kind === "https-interception"
        ? "The HTTPS registration request received a plain HTTP response, so a proxy, VPN, antivirus HTTPS scan, or captive portal is intercepting api.cloudflareclient.com. Disable HTTPS interception or complete the captive-portal login, then retry."
        : kind === "proxy"
          ? "The proxy connection to Cloudflare failed before reaching the API; check proxy/VPN settings, then retry or use Direct."
          : "Cloudflare did not report a rate limit; check the error above, retry, or switch the WARP protocol to WireGuard or use Direct."
  return `usque register failed (${code}): ${detail}. ${hint}`
}

async function registerIdentity(
  usque: string,
  dir: string,
  tag: string,
  log: (line: string) => void,
): Promise<{ ok: true; configPath: string } | Failure> {
  const configPath = tempConfigPath(dir, tag)
  rmSync(configPath, { force: true })
  const backoff = registrationBackoffRemaining(dir)
  if (backoff > 0) {
    const minutes = Math.max(1, Math.ceil(backoff / 60_000))
    return {
      ok: false,
      step: "register",
      retryAfterMs: backoff,
      error: `usque register is cooling down after Cloudflare rate limiting. Try again in ${minutes} min. You can switch the WARP protocol to WireGuard in Network settings, or use Direct.`,
    }
  }
  log("[masque] usque register")
  const registered = await run(usque, usqueRegisterArgs(configPath), 45_000)
  if (registered.code !== 0 || !existsSync(configPath)) {
    const detail = clean(
      registered.stderr || registered.stdout || registered.error || "register failed",
    )
    const kind = classifyRegistrationFailure(detail)
    if (kind === "rate-limit") noteRegistrationBackoff(dir, undefined, REGISTRATION_BACKOFF_MS, detail.slice(0, 200))
    log(`[masque] register failed kind=${kind} code=${registered.code} ${detail.slice(0, 300)}`)
    return {
      ok: false,
      step: "register",
      ...(kind === "rate-limit" ? { retryAfterMs: REGISTRATION_BACKOFF_MS } : {}),
      error: usqueRegisterFailureMessage(registered.code, detail),
    }
  }
  clearRegistrationBackoff(dir)
  return { ok: true, configPath }
}

function resetAttemptLog(path: string): number {
  try {
    writeFileSync(path, "", { encoding: "utf8", mode: 0o600 })
    return 0
  } catch {
    return 0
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

type ListenerWait =
  | { readonly kind: "listening" }
  | { readonly kind: "cancelled" }
  | { readonly kind: "exited" | "timeout"; readonly tail: string[] }

async function waitForListener(
  pidFile: string,
  logPath: string,
  logOffset: number,
  timeoutMs: number,
  cancelled?: () => boolean,
): Promise<ListenerWait> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cancelled?.()) return { kind: "cancelled" }
    const record = readPidRecord(pidFile)
    if (record && record.childPid > 0 && !isAlive(record.childPid)) {
      return { kind: "exited", tail: tailLogLines(logPath, 5) }
    }
    if (usqueListenerReady(readLogSince(logPath, logOffset))) return { kind: "listening" }
    await sleep(100)
  }
  return { kind: "timeout", tail: tailLogLines(logPath, 5) }
}

async function startProxy(
  usque: string,
  options: WarpSetupOptions,
  dir: string,
  configPath: string,
  label: string,
  log: (line: string) => void,
  reject?: (ip: string) => WarpIdentityRejection | undefined,
): Promise<{ ok: true; tunnel: WarpTunnel } | Failure> {
  const pidFile = join(dir, PID_FILE)
  const logPath = join(dir, LOG_FILE)
  const fetchImpl = options.probeFetch ?? rawFetch()
  const readyTimeoutMs = Math.max(250, options.readyTimeoutMs ?? READY_TIMEOUT_MS)
  const traceTimeoutMs = options.traceTimeoutMs ?? TRACE_VERIFY_TIMEOUT_MS
  const cancelledFailure = (): Failure => ({
    ok: false,
    step: "cancelled",
    error: "WARP setup was cancelled",
    retryable: true,
  })
  if (options.cancelled?.()) {
    await stopSupervisedPid(pidFile)
    return cancelledFailure()
  }
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  try {
    const port = await pickFreePort()
    const username = randomCredential()
    const password = randomCredential()
    const spec: SupervisorSpec = {
      kind: "masque",
      binary: usque,
      args: usqueProxyArgs({ configPath, port, username, password }),
      configPath,
      parentPid: process.pid,
      pidFile,
      logPath,
    }
    const logOffset = resetAttemptLog(logPath)
    log(`[masque] start identity=${label} port=${port}`)
    try {
      spawnSupervisor(spec)
    } catch (error) {
      return {
        ok: false,
        step: "start",
        error: error instanceof Error ? error.message : String(error),
        retryable: true,
      }
    }
    const wait = await waitForListener(pidFile, logPath, logOffset, readyTimeoutMs, options.cancelled)
    if (wait.kind === "cancelled") {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    if (wait.kind !== "listening") {
      await stopSupervisedPid(pidFile)
      const tail = wait.tail
      return {
        ok: false,
        step: wait.kind === "exited" ? "start" : "ready",
        retryable: true,
        error:
          wait.kind === "exited"
            ? `usque exited before the MASQUE proxy started${tail.length ? `: ${tail[tail.length - 1]}` : ""}`
            : `WARP MASQUE proxy did not start${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    const httpUrl = `http://${encodeURIComponent(username)}:${encodeURIComponent(password)}@127.0.0.1:${port}`
    const trace = await waitForWarpTrace(httpUrl, traceTimeoutMs, fetchImpl)
    if (!trace.ok) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      return {
        ok: false,
        step: "trace",
        error: trace.error,
        retryable: true,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    if (options.cancelled?.()) {
      await stopSupervisedPid(pidFile)
      return cancelledFailure()
    }
    const rejection = reject?.(trace.ip)
    if (rejection) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      log(`[masque] rejected ip=${trace.ip} step=${rejection.step}: ${rejection.error}`)
      return {
        ok: false,
        step: rejection.step,
        error: rejection.error,
        retryable: true,
        ...(tail.length > 0 ? { logTail: tail } : {}),
      }
    }
    log(`[masque] ready ip=${trace.ip}`)
    return {
      ok: true,
      tunnel: {
        dir,
        configPath,
        pidFile,
        logPath,
        httpPort: port,
        username: `${username}:${password}`,
        password,
        httpUrl,
        exitIp: trace.ip,
      },
    }
  } catch (error) {
    await stopSupervisedPid(pidFile)
    return {
      ok: false,
      step: "setup",
      error: error instanceof Error ? error.message : String(error),
      retryable: true,
    }
  }
}

export async function setupMasque(options: WarpSetupOptions = {}): Promise<WarpSetupResult> {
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

  const savedPath = join(dir, CONFIG_FILE)
  const cachedPath = join(dir, CACHED_CONFIG_FILE)
  let firstFailure: Failure | undefined
  if (options.freshIdentity !== true) {
    const existingPath = existsSync(savedPath) ? savedPath : existsSync(cachedPath) ? cachedPath : undefined
    if (existingPath) {
      const result = await startProxy(deps.usque, options, dir, existingPath, "saved", log)
      if (result.ok) return { ok: true, tunnel: result.tunnel }
      if (options.cancelled?.() || result.step === "cancelled") {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
      firstFailure = result
    }
  }

  const fresh = await registerIdentity(deps.usque, dir, "fresh", log)
  if (fresh.ok) {
    try {
      const result = await startProxy(deps.usque, options, dir, fresh.configPath, "fresh", log)
      if (result.ok) {
        promoteConfig(dir, fresh.configPath)
        return { ok: true, tunnel: result.tunnel }
      }
      if (options.cancelled?.() || result.step === "cancelled") {
        await stopSupervisedPid(pidFile)
        return cancelledResult()
      }
      if (!firstFailure) firstFailure = result
    } finally {
      rmSync(fresh.configPath, { force: true })
    }
  } else if (!firstFailure) {
    await stopSupervisedPid(pidFile)
    if (options.cancelled?.()) return cancelledResult()
    return {
      ok: false,
      step: fresh.step,
      error: fresh.error,
      ...(fresh.retryAfterMs !== undefined ? { retryAfterMs: fresh.retryAfterMs } : {}),
    }
  }

  await stopSupervisedPid(pidFile)
  const failure = firstFailure ?? { ok: false, step: "setup", error: "WARP MASQUE setup failed" }
  return {
    ok: false,
    step: failure.step,
    error: failure.error,
    ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
    ...(failure.logTail && failure.logTail.length > 0 ? { logTail: failure.logTail } : {}),
  }
}

export async function stopMasque(owner = "default"): Promise<void> {
  const dir = warpStateDir(owner)
  const pidFile = join(dir, PID_FILE)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  writeDiag(`[masque] stopped owner=${owner}`)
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

export async function rotateMasque(options: WarpRotationOptions = {}): Promise<WarpRotationOutcome> {
  const log = (line: string) => logTo(options.log, line)
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    log(`[masque] ${line}`)
  }
  const dir = warpStateDir(options.owner)
  const pidFile = join(dir, PID_FILE)
  const savedPath = join(dir, CONFIG_FILE)
  const cachedPath = join(dir, CACHED_CONFIG_FILE)
  const hadLiveTunnel = (() => {
    const record = readPidRecord(pidFile)
    return record !== undefined && record.childPid > 0 && isAlive(record.childPid)
  })()
  const ipBefore = options.ipBefore ?? null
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

  const rejectIdentity = (ip: string) =>
    warpIdentityRejection(ipBefore, ip, { rejectIdentities: options.rejectIdentities })

  // Keep the previous config in a temp file so a fresh config can be promoted
  // without losing the fallback identity.
  const restorePath = tempConfigPath(dir, "previous")
  const previousText = readConfigText(savedPath) ?? readConfigText(cachedPath)
  if (previousText) {
    try {
      writeFileSync(restorePath, previousText, { encoding: "utf8", mode: 0o600 })
    } catch {
      /* restore becomes unavailable; rotation still tries fresh identities */
    }
  }

  step("register fresh usque identity")
  const fresh = await registerIdentity(deps.usque, dir, "fresh", log)
  if (options.cancelled?.()) {
    rmSync(fresh.ok ? fresh.configPath : tempConfigPath(dir, "fresh"), { force: true })
    rmSync(restorePath, { force: true })
    return cancelledOutcome(true)
  }
  if (!fresh.ok) {
    rmSync(restorePath, { force: true })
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

    const freshResult = await startProxy(deps.usque, options, dir, fresh.configPath, "fresh", log, rejectIdentity)
    if (freshResult.ok) {
      promoteConfig(dir, fresh.configPath)
      return rotationResult(ipBefore, freshResult.tunnel, steps)
    }
    if (freshResult.step === "cancelled" || options.cancelled?.()) return cancelledOutcome()
    firstFailure = freshResult
    if (isIdentityFailure(freshResult)) identityFailure = freshResult
    step(`fresh identity failed step=${freshResult.step} error=${freshResult.error}`)

    step("register backup usque identity")
    const backup = await registerIdentity(deps.usque, dir, "backup", log)
    if (options.cancelled?.()) {
      rmSync(backup.ok ? backup.configPath : tempConfigPath(dir, "backup"), { force: true })
      return cancelledOutcome()
    }
    if (backup.ok) {
      try {
        const backupResult = await startProxy(deps.usque, options, dir, backup.configPath, "backup", log, rejectIdentity)
        if (backupResult.ok) {
          promoteConfig(dir, backup.configPath)
          return rotationResult(ipBefore, backupResult.tunnel, steps)
        }
        if (backupResult.step === "cancelled" || options.cancelled?.()) return cancelledOutcome()
        if (isIdentityFailure(backupResult)) identityFailure ??= backupResult
        if (backupResult.retryAfterMs !== undefined) retryAfterMs = backupResult.retryAfterMs
        step(`backup identity failed step=${backupResult.step} error=${backupResult.error}`)
      } finally {
        rmSync(backup.configPath, { force: true })
      }
    } else {
      if (backup.retryAfterMs !== undefined) retryAfterMs = backup.retryAfterMs
      step(`backup register failed step=${backup.step} error=${backup.error}`)
    }

    if (options.cancelled?.()) return cancelledOutcome()
    if (existsSync(restorePath)) {
      step("restore previous identity")
      const restored = await startProxy(deps.usque, options, dir, restorePath, "previous", log)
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
      step(`previous identity failed step=${restored.step} error=${restored.error}`)
    }
  } finally {
    rmSync(fresh.configPath, { force: true })
    rmSync(tempConfigPath(dir, "backup"), { force: true })
    rmSync(restorePath, { force: true })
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

export const MASQUE_VERSIONS = { usque: USQUE_VERSION } as const
