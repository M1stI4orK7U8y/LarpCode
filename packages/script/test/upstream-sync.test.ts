import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_BRANCH,
  DEFAULT_UPSTREAM,
  TABLE_END,
  TABLE_START,
  checkState,
  defaultState,
  loadState,
  normalizeSha,
  parseLsRemote,
  recordState,
  renderTable,
  saveState,
  statePath,
  updateVendorDoc,
  vendorPath,
  type UpstreamState,
} from "../../../script/upstream-sync"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-upstream-sync-test-"))
const script = path.resolve(import.meta.dir, "../../../script/upstream-sync.ts")

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function tempDir(name: string) {
  const dir = path.join(root, `${name}-${Math.random().toString(36).slice(2)}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

describe("upstream sync state", () => {
  test("defaults point at OpenCode dev and loadState tolerates missing or malformed files", () => {
    const dir = tempDir("defaults")
    expect(defaultState()).toMatchObject({
      upstream: DEFAULT_UPSTREAM,
      branch: DEFAULT_BRANCH,
      syncedCommit: null,
      syncedAt: null,
      checkedAt: null,
      latestCommit: null,
      latestAt: null,
    })
    expect(loadState(dir)).toEqual(defaultState())
    expect(statePath(dir)).toBe(path.join(dir, ".upstream-sync.json"))
    expect(vendorPath(dir)).toBe(path.join(dir, "VENDOR.md"))

    fs.writeFileSync(statePath(dir), "not json", "utf8")
    expect(loadState(dir)).toEqual(defaultState())

    fs.writeFileSync(statePath(dir), JSON.stringify({ upstream: "", branch: 5, syncedCommit: 7, notes: "kept" }), "utf8")
    const partial = loadState(dir)
    expect(partial).toMatchObject({
      upstream: DEFAULT_UPSTREAM,
      branch: DEFAULT_BRANCH,
      syncedCommit: null,
      notes: "kept",
    })
  })

  test("saveState and loadState round-trip all fields", () => {
    const dir = tempDir("roundtrip")
    const state: UpstreamState = {
      upstream: "https://example.test/upstream.git",
      branch: "main",
      syncedCommit: "a".repeat(40),
      syncedAt: "2026-01-02T03:04:05.000Z",
      checkedAt: "2026-01-03T03:04:05.000Z",
      latestCommit: "b".repeat(40),
      latestAt: "2026-01-04T03:04:05.000Z",
      notes: "note",
    }
    saveState(dir, state)
    expect(loadState(dir)).toEqual(state)
    expect(fs.readFileSync(statePath(dir), "utf8").endsWith("\n")).toBe(true)
  })

  test("renderTable escapes pipes and renders missing values as not recorded", () => {
    const state: UpstreamState = {
      ...defaultState(),
      upstream: "https://example.test/a|b.git",
      branch: "dev",
      syncedCommit: "c".repeat(40),
      latestCommit: "d".repeat(40),
    }
    const table = renderTable(state)
    expect(table).toContain("| Upstream | https://example.test/a\\|b.git |")
    expect(table).toContain("| Branch | dev |")
    expect(table).toContain(`| Last synced upstream commit | ${"c".repeat(40)} |`)
    expect(table).toContain("| Last synced at | not recorded |")
    expect(table).toContain(`| Latest upstream commit seen | ${"d".repeat(40)} |`)
  })

  test("updateVendorDoc replaces only the marked table and reports changes", () => {
    const dir = tempDir("vendor")
    expect(updateVendorDoc(dir, defaultState())).toBe(false)

    const before = `# Vendor\n\nIntro\n\n${TABLE_START}\nold table\n${TABLE_END}\n\nOutro\n`
    fs.writeFileSync(vendorPath(dir), before, "utf8")
    expect(updateVendorDoc(dir, defaultState())).toBe(true)
    const updated = fs.readFileSync(vendorPath(dir), "utf8")
    expect(updated).toContain("# Vendor\n\nIntro\n\n")
    expect(updated).toContain(renderTable(defaultState()))
    expect(updated).toContain("\n\nOutro\n")
    expect(updated).not.toContain("old table")
    expect(updateVendorDoc(dir, defaultState())).toBe(false)

    fs.writeFileSync(vendorPath(dir), "no markers", "utf8")
    expect(updateVendorDoc(dir, defaultState())).toBe(false)
  })

  test("parses ls-remote output and normalizes commit hashes", () => {
    const sha = "ABCDEF0123456789ABCDEF0123456789ABCDEF01"
    expect(parseLsRemote(`${sha}\trefs/heads/dev\n`)).toBe(sha.toLowerCase())
    expect(parseLsRemote(`other\trefs/heads/dev\n${sha}\trefs/heads/main`)).toBe(sha.toLowerCase())
    expect(parseLsRemote("not a sha\trefs/heads/dev")).toBeNull()
    expect(parseLsRemote("")).toBeNull()

    expect(normalizeSha("  AbCdEf0 \n")).toBe("abcdef0")
    expect(normalizeSha("a".repeat(40))).toBe("a".repeat(40))
    expect(normalizeSha("abc")).toBeNull()
    expect(normalizeSha("z".repeat(40))).toBeNull()
  })

  test("offline check does not modify state and recordState validates input", () => {
    const dir = tempDir("check")
    const state = defaultState()
    const offline = checkState(dir, state, { offline: true })
    expect(offline).toEqual({ state, changed: false })

    const invalid = recordState(dir, state, "nope")
    expect(invalid.state).toBe(state)
    expect(invalid.error).toBe("Invalid commit: nope")

    // With no git repository present, a syntactically valid commit is recorded
    // as given with the current time and stays stable for the next check.
    const recorded = recordState(dir, state, "ABCDEF0")
    expect(recorded.error).toBeUndefined()
    expect(recorded.state).toMatchObject({
      syncedCommit: "abcdef0",
      latestCommit: "abcdef0",
      checkedAt: recorded.state.syncedAt,
    })
    expect(recorded.state.syncedAt).toBeTruthy()
    expect(checkState(dir, recorded.state, { offline: true }).state).toBe(recorded.state)
  })

  test("the CLI status command works offline in a project directory", () => {
    const dir = tempDir("cli")
    fs.writeFileSync(
      vendorPath(dir),
      `# Vendor\n\n${TABLE_START}\nold\n${TABLE_END}\n`,
      "utf8",
    )
    const proc = Bun.spawnSync(["bun", script, "record", "a".repeat(40), "--json"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(proc.exitCode).toBe(0)
    const recorded = JSON.parse(Buffer.from(proc.stdout).toString("utf8")) as { ok: boolean; state: UpstreamState }
    expect(recorded.ok).toBe(true)
    expect(recorded.state.syncedCommit).toBe("a".repeat(40))
    expect(loadState(dir).syncedCommit).toBe("a".repeat(40))
    expect(fs.readFileSync(vendorPath(dir), "utf8")).toContain("a".repeat(40))

    const status = Bun.spawnSync(["bun", script, "status", "--offline", "--json"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(status.exitCode).toBe(0)
    const parsed = JSON.parse(Buffer.from(status.stdout).toString("utf8")) as { ok: boolean; state: UpstreamState }
    expect(parsed.ok).toBe(true)
    expect(parsed.state.syncedCommit).toBe("a".repeat(40))

    const bad = Bun.spawnSync(["bun", script, "record", "bad-sha"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(bad.exitCode).toBe(1)
    expect(Buffer.from(bad.stderr).toString("utf8")).toContain("Invalid commit: bad-sha")
  })
})
