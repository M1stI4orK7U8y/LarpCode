// Parent-watchdog supervisor for wireproxy, usque, and tor. The server spawns
// this hidden mode (larpcode --egress-supervisor=<base64 JSON>); it spawns the
// real child without `detached`, pipes its output into a capped log, writes a
// PID record, and kills the child as soon as the server parent disappears.
// Children never inherit ambient proxy environment variables.

import { spawn, type ChildProcess } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { withoutProxyEnv } from "./larpcode-egress-env.js"
import { commandLineForPid, isPidAlive, killPid, sleep } from "./larpcode-egress-state.js"

export type SupervisorKind = "warp" | "masque" | "tor"

export type SupervisorSpec = {
  readonly kind: SupervisorKind
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly configPath: string
  readonly parentPid: number
  readonly pidFile: string
  readonly logPath: string
  readonly env?: Record<string, string>
}

export type PidRecord = {
  readonly supervisorPid?: number
  readonly childPid: number
  readonly kind?: SupervisorKind
  readonly command: string
  readonly configPath: string
}

export const SUPERVISOR_FLAG = "--egress-supervisor="

export function encodeSupervisorSpec(spec: SupervisorSpec): string {
  return Buffer.from(JSON.stringify(spec), "utf8").toString("base64url")
}

export function decodeSupervisorSpec(value: string): SupervisorSpec {
  const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as SupervisorSpec
  if (!parsed || typeof parsed !== "object" || typeof parsed.binary !== "string" || typeof parsed.parentPid !== "number") {
    throw new Error("invalid egress supervisor spec")
  }
  return parsed
}

/** Arguments passed to process.execPath to start the hidden supervisor mode. */
export function supervisorArgv(spec: SupervisorSpec): string[] {
  const encoded = encodeSupervisorSpec(spec)
  const isDevBun = /(^|[\\/])bun(\.exe)?$/i.test(process.execPath)
  if (isDevBun) {
    const main = typeof Bun !== "undefined" && Bun.main ? Bun.main : process.argv[1]
    return [main, `${SUPERVISOR_FLAG}${encoded}`]
  }
  return [`${SUPERVISOR_FLAG}${encoded}`]
}

export function supervisorSpecFromArgv(argv: ReadonlyArray<string>): SupervisorSpec | undefined {
  const found = argv.find((arg) => arg.startsWith(SUPERVISOR_FLAG))
  if (!found) return undefined
  return decodeSupervisorSpec(found.slice(SUPERVISOR_FLAG.length))
}

export function capLogFile(file: string, maxBytes = 512 * 1024): void {
  try {
    if (!existsSync(file)) return
    if (statSync(file).size <= maxBytes) return
    const keep = Math.floor(maxBytes / 2)
    const raw = readFileSync(file)
    writeFileSync(file, raw.subarray(raw.length - keep))
  } catch {
    /* logging best effort */
  }
}

export function readPidRecord(pidFile: string): PidRecord | undefined {
  try {
    const raw = JSON.parse(readFileSync(pidFile, "utf8")) as PidRecord
    if (!raw || typeof raw.childPid !== "number" || !Number.isFinite(raw.childPid)) return undefined
    if (typeof raw.configPath !== "string") return undefined
    return raw
  } catch {
    return undefined
  }
}

export function writePidRecord(pidFile: string, record: PidRecord): void {
  writeFileSync(pidFile, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 })
}

export function commandMatchesLarpcode(record: PidRecord, marker: string): boolean {
  if (!record.configPath || !record.configPath.includes(marker)) return false
  const cmd = commandLineForPid(record.childPid)
  if (!cmd) return false
  const lower = cmd.toLowerCase()
  return (
    (lower.includes("wireproxy") || lower.includes("usque") || /(^|[\\/\s])tor(\.exe)?(\s|$)/i.test(cmd)) &&
    cmd.includes(record.configPath)
  )
}

/**
 * Kill a stale child only when its command line proves it belongs to this
 * LarpCode owner directory/config. Never kills an unrelated wireproxy/tor.
 */
export function cleanupStalePid(pidFile: string, marker = "opencode"): { killed: boolean; reason?: string } {
  const record = readPidRecord(pidFile)
  if (!record) {
    try {
      if (existsSync(pidFile)) unlinkSync(pidFile)
    } catch {
      /* ignore */
    }
    return { killed: false, reason: "no pid record" }
  }
  if (!isPidAlive(record.childPid)) {
    try {
      unlinkSync(pidFile)
    } catch {
      /* ignore */
    }
    return { killed: false, reason: "already exited" }
  }
  if (!commandMatchesLarpcode(record, marker)) {
    return { killed: false, reason: "pid does not belong to LarpCode" }
  }
  const killed = killPid(record.childPid, "SIGTERM")
  if (!killed) return { killed: false, reason: "could not signal stale child" }
  try {
    unlinkSync(pidFile)
  } catch {
    /* ignore */
  }
  return { killed: true }
}

export async function stopSupervisedPid(pidFile: string, timeoutMs = 4_000): Promise<{ stopped: boolean }> {
  const record = readPidRecord(pidFile)
  if (!record) return { stopped: true }
  if (record.supervisorPid && isPidAlive(record.supervisorPid)) killPid(record.supervisorPid, "SIGTERM")
  else if (isPidAlive(record.childPid)) killPid(record.childPid, "SIGTERM")
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && isPidAlive(record.childPid)) await sleep(100)
  if (isPidAlive(record.childPid)) {
    killPid(record.childPid, "SIGKILL")
    await sleep(100)
  }
  if (record.supervisorPid && isPidAlive(record.supervisorPid)) {
    killPid(record.supervisorPid, "SIGKILL")
  }
  try {
    if (existsSync(pidFile)) unlinkSync(pidFile)
  } catch {
    /* ignore */
  }
  return { stopped: !isPidAlive(record.childPid) }
}

export function tailLogLines(file: string, count = 5): string[] {
  try {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim().length > 0)
    return lines.slice(-Math.max(1, count))
  } catch {
    return []
  }
}

/** Spawn a supervised child from the server side and return the supervisor handle. */
export function spawnSupervisor(spec: SupervisorSpec): ChildProcess {
  const args = supervisorArgv(spec)
  capLogFile(spec.logPath)
  const child = spawn(process.execPath, args, {
    stdio: "ignore",
    windowsHide: true,
    env: withoutProxyEnv({ ...process.env, ...(spec.env ?? {}) }),
  })
  child.unref()
  return child
}

/**
 * Hidden CLI supervisor entry. Watches the parent every 2s, forwards
 * SIGTERM/SIGINT, and owns cleanup of the child + pid record.
 */
export async function runSupervisor(spec: SupervisorSpec): Promise<number> {
  if (!existsSync(spec.binary)) {
    writePidRecord(spec.pidFile, {
      supervisorPid: process.pid,
      childPid: 0,
      kind: spec.kind,
      command: spec.binary,
      configPath: spec.configPath,
    })
    return 1
  }
  capLogFile(spec.logPath)
  const logFd = openSync(spec.logPath, "a", 0o600)
  const child = spawn(spec.binary, [...spec.args], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: false,
    env: withoutProxyEnv({ ...process.env, ...(spec.env ?? {}) }),
  })
  const write = (chunk: Buffer | string) => {
    try {
      writeSync(logFd, typeof chunk === "string" ? chunk : chunk.toString("utf8"))
    } catch {
      /* ignore */
    }
  }
  child.stdout?.on("data", write)
  child.stderr?.on("data", write)
  const pidFile = spec.pidFile
  let done = false
  const cleanup = (signal?: NodeJS.Signals) => {
    if (done) return
    done = true
    if (child.pid && isPidAlive(child.pid)) {
      try {
        killPid(child.pid, signal ?? "SIGTERM")
      } catch {
        /* ignore */
      }
    }
    try {
      closeSync(logFd)
    } catch {
      /* ignore */
    }
    try {
      if (existsSync(pidFile)) unlinkSync(pidFile)
    } catch {
      /* ignore */
    }
  }
  if (child.pid) {
    writePidRecord(pidFile, {
      supervisorPid: process.pid,
      childPid: child.pid,
      kind: spec.kind,
      command: spec.binary,
      configPath: spec.configPath,
    })
  }
  const forward = (signal: NodeJS.Signals) => () => {
    if (child.pid && isPidAlive(child.pid)) killPid(child.pid, signal)
    cleanup(signal)
    process.exit(0)
  }
  process.once("SIGTERM", forward("SIGTERM"))
  process.once("SIGINT", forward("SIGINT"))
  process.on("exit", () => cleanup())
  const watchdog = setInterval(() => {
    if (!isPidAlive(spec.parentPid)) {
      cleanup("SIGTERM")
      clearInterval(watchdog)
      setTimeout(() => {
        if (child.pid && isPidAlive(child.pid)) killPid(child.pid, "SIGKILL")
        process.exit(0)
      }, 250).unref?.()
      return
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      cleanup()
      clearInterval(watchdog)
      process.exit(0)
    }
  }, 2_000)
  watchdog.unref?.()
  await new Promise<void>((resolve) => {
    child.once("exit", () => {
      cleanup()
      clearInterval(watchdog)
      resolve()
    })
    child.once("error", () => {
      cleanup()
      clearInterval(watchdog)
      resolve()
    })
  })
  return child.exitCode ?? 0
}

export function removePidFile(pidFile: string): void {
  try {
    rmSync(pidFile, { force: true })
  } catch {
    /* ignore */
  }
}
