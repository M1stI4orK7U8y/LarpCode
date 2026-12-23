import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  SUPERVISOR_FLAG,
  capLogFile,
  cleanupStalePid,
  decodeSupervisorSpec,
  encodeSupervisorSpec,
  readPidRecord,
  removePidFile,
  runSupervisor,
  supervisorArgv,
  supervisorSpecFromArgv,
  tailLogLines,
  writePidRecord,
  type SupervisorSpec,
} from "../src/larpcode-egress-supervisor.js"
import { isPidAlive, sleep } from "../src/larpcode-egress-state.js"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-supervisor-test-"))
const children: Array<{ kill: () => void }> = []

afterAll(() => {
  for (const child of children) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  fs.rmSync(root, { recursive: true, force: true })
})

function spawnSleeper(extraArgs: string[] = []) {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", ...extraArgs], {
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  })
  children.push(child)
  return child
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value) return value
    await sleep(50)
  }
  throw new Error("timed out waiting for condition")
}

function spec(overrides: Partial<SupervisorSpec> = {}): SupervisorSpec {
  return {
    kind: "warp",
    binary: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    configPath: path.join(root, "wireproxy.conf"),
    parentPid: process.pid,
    pidFile: path.join(root, "wireproxy.pid"),
    logPath: path.join(root, "wireproxy.log"),
    ...overrides,
  }
}

describe("supervisor spec encoding", () => {
  test("round-trips through argv and rejects malformed specs", () => {
    const value = spec({ env: { LARPCODE_DIAG: "1" } })
    expect(decodeSupervisorSpec(encodeSupervisorSpec(value))).toEqual(value)
    expect(supervisorSpecFromArgv(["larpcode", `${SUPERVISOR_FLAG}${encodeSupervisorSpec(value)}`])).toEqual(value)
    expect(supervisorSpecFromArgv(["larpcode", "serve"])).toBeUndefined()
    expect(() => decodeSupervisorSpec(Buffer.from("{}", "utf8").toString("base64url"))).toThrow(
      "invalid egress supervisor spec",
    )
    expect(() => decodeSupervisorSpec("not-base64-json")).toThrow()

    const argv = supervisorArgv(value)
    expect(argv.some((arg) => arg.startsWith(SUPERVISOR_FLAG))).toBe(true)
    expect(supervisorSpecFromArgv(argv)).toEqual(value)
  })
})

describe("supervisor log and pid helpers", () => {
  test("capLogFile truncates large logs to the newest half and ignores small or missing files", () => {
    const file = path.join(root, "capped.log")
    capLogFile(file, 100)
    expect(fs.existsSync(file)).toBe(false)

    fs.writeFileSync(file, "small", "utf8")
    capLogFile(file, 100)
    expect(fs.readFileSync(file, "utf8")).toBe("small")

    fs.writeFileSync(file, "a".repeat(60) + "b".repeat(60), "utf8")
    capLogFile(file, 100)
    const capped = fs.readFileSync(file, "utf8")
    expect(capped.length).toBe(50)
    expect(capped).toBe("b".repeat(50))
  })

  test("pid records validate shape and tailLogLines returns the last non-empty lines", () => {
    const pidFile = path.join(root, "pid.json")
    expect(readPidRecord(pidFile)).toBeUndefined()
    fs.writeFileSync(pidFile, JSON.stringify({ childPid: "nope", configPath: "x" }), "utf8")
    expect(readPidRecord(pidFile)).toBeUndefined()
    fs.writeFileSync(pidFile, JSON.stringify({ childPid: 123, configPath: "x", command: "wireproxy" }), "utf8")
    expect(readPidRecord(pidFile)).toEqual({ childPid: 123, configPath: "x", command: "wireproxy" })

    writePidRecord(pidFile, { childPid: 456, configPath: "/tmp/x", supervisorPid: 789, kind: "tor", command: "tor" })
    expect(readPidRecord(pidFile)).toMatchObject({ childPid: 456, supervisorPid: 789, kind: "tor" })
    removePidFile(pidFile)
    expect(fs.existsSync(pidFile)).toBe(false)

    const log = path.join(root, "lines.log")
    fs.writeFileSync(log, "one\n\ntwo\r\nthree\n", "utf8")
    expect(tailLogLines(log, 2)).toEqual(["two", "three"])
    expect(tailLogLines(path.join(root, "missing.log"))).toEqual([])
  })
})

describe("stale PID cleanup", () => {
  test("removes dead records and records without a valid pid", () => {
    const pidFile = path.join(root, "dead.pid")
    writePidRecord(pidFile, { childPid: 999_999_999, configPath: path.join(root, "opencode", "wireproxy.conf"), command: "wireproxy" })
    expect(cleanupStalePid(pidFile, root)).toEqual({ killed: false, reason: "already exited" })
    expect(fs.existsSync(pidFile)).toBe(false)

    fs.writeFileSync(pidFile, "not json", "utf8")
    expect(cleanupStalePid(pidFile, root)).toEqual({ killed: false, reason: "no pid record" })
    expect(fs.existsSync(pidFile)).toBe(false)
  })

  test("kills a live child only when its command line matches the LarpCode config", async () => {
    const marker = "opencode"
    const configPath = path.join(root, marker, "egress", "owner", "wireproxy.conf")
    fs.mkdirSync(path.dirname(configPath), { recursive: true })

    const unrelated = spawnSleeper([configPath])
    const unrelatedPidFile = path.join(root, "unrelated.pid")
    writePidRecord(unrelatedPidFile, { childPid: unrelated.pid, configPath, command: "wireproxy" })
    const wrongMarker = cleanupStalePid(unrelatedPidFile, "some-other-marker")
    expect(wrongMarker).toEqual({ killed: false, reason: "pid does not belong to LarpCode" })
    expect(isPidAlive(unrelated.pid)).toBe(true)
    expect(fs.existsSync(unrelatedPidFile)).toBe(true)

    const owned = spawnSleeper([configPath])
    const ownedPidFile = path.join(root, "owned.pid")
    writePidRecord(ownedPidFile, { childPid: owned.pid, configPath, command: "wireproxy" })
    const cleaned = cleanupStalePid(ownedPidFile, marker)
    expect(cleaned).toEqual({ killed: true })
    await waitFor(() => (isPidAlive(owned.pid) ? undefined : true))
    expect(fs.existsSync(ownedPidFile)).toBe(false)
  }, 30_000)
})

describe("supervisor process lifecycle", () => {
  const harness = path.join(root, "run-supervisor.ts")
  fs.writeFileSync(
    harness,
    [
      `import { runSupervisor, supervisorSpecFromArgv } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/larpcode-egress-supervisor.ts"))}`,
      "const spec = supervisorSpecFromArgv(process.argv)",
      "if (!spec) process.exit(2)",
      "process.exit(await runSupervisor(spec))",
    ].join("\n"),
    "utf8",
  )

  function spawnHarness(value: SupervisorSpec) {
    const child = Bun.spawn([process.execPath, harness, `${SUPERVISOR_FLAG}${encodeSupervisorSpec(value)}`], {
      stdio: ["ignore", "ignore", "ignore"],
      windowsHide: true,
    })
    children.push(child)
    return child
  }

  test("missing binaries record failure and exit non-zero", async () => {
    const pidFile = path.join(root, "missing.pid")
    const value = spec({ binary: path.join(root, "no-such-binary"), pidFile })
    expect(await runSupervisor(value)).toBe(1)
    expect(readPidRecord(pidFile)).toMatchObject({ childPid: 0, kind: "warp" })
  })

  test("runs supervised children without inherited proxy environment", async () => {
    const output = path.join(root, "child-env.json")
    const pidFile = path.join(root, "env-child.pid")
    const logPath = path.join(root, "env-child.log")
    const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"] as const
    const savedProxy = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]))
    const script = `require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.env))`
    for (const key of proxyKeys) process.env[key] = "http://127.0.0.1:9"
    process.env.LARPCODE_ENV_KEEP = "keep-me"
    try {
      const value = spec({
        kind: "masque",
        binary: process.execPath,
        args: ["-e", script],
        pidFile,
        logPath,
      })
      expect(await runSupervisor(value)).toBe(0)
      const childEnv = JSON.parse(fs.readFileSync(output, "utf8")) as Record<string, string>
      for (const key of proxyKeys) expect(childEnv[key]).toBeUndefined()
      expect(childEnv.LARPCODE_ENV_KEEP).toBe("keep-me")
    } finally {
      for (const key of proxyKeys) {
        const before = savedProxy[key]
        if (before === undefined) delete process.env[key]
        else process.env[key] = before
      }
      delete process.env.LARPCODE_ENV_KEEP
    }
  })

  test("parent death kills the supervised child and removes the pid record", async () => {
    const parent = spawnSleeper()
    const pidFile = path.join(root, "parent-death.pid")
    const logPath = path.join(root, "parent-death.log")
    const value = spec({ parentPid: parent.pid, pidFile, logPath })
    const supervisor = spawnHarness(value)
    const record = await waitFor(() => {
      const current = readPidRecord(pidFile)
      return current && current.childPid > 0 ? current : undefined
    })
    expect(isPidAlive(record.childPid)).toBe(true)
    expect(isPidAlive(supervisor.pid)).toBe(true)

    parent.kill()
    await waitFor(() => (isPidAlive(record.childPid) ? undefined : true), 10_000)
    await waitFor(() => (fs.existsSync(pidFile) ? undefined : true), 10_000)
    await waitFor(() => (isPidAlive(supervisor.pid) ? undefined : true), 10_000)
    expect(fs.existsSync(pidFile)).toBe(false)
  }, 30_000)

  test.skipIf(process.platform === "win32")("SIGTERM forwards to the child and cleans up", async () => {
    const pidFile = path.join(root, "sigterm.pid")
    const logPath = path.join(root, "sigterm.log")
    const value = spec({ parentPid: process.pid, pidFile, logPath })
    const supervisor = spawnHarness(value)
    const record = await waitFor(() => {
      const current = readPidRecord(pidFile)
      return current && current.childPid > 0 ? current : undefined
    })
    process.kill(supervisor.pid, "SIGTERM")
    await waitFor(() => (isPidAlive(record.childPid) ? undefined : true), 10_000)
    await waitFor(() => (fs.existsSync(pidFile) ? undefined : true), 10_000)
  }, 30_000)
})
