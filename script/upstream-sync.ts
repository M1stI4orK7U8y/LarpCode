#!/usr/bin/env bun
/**
 * Upstream sync tracking for LarpCode.
 *
 * LarpCode is a fork of OpenCode (https://github.com/anomalyco/opencode) whose
 * history was squashed, so there is no stored link to an upstream commit. This
 * script records and checks that link:
 *
 *   bun script/upstream-sync.ts status [--offline] [--json]
 *   bun script/upstream-sync.ts check  [--offline] [--json]
 *   bun script/upstream-sync.ts record <upstream-sha> [--json]
 *
 * State lives in `.upstream-sync.json`; `VENDOR.md` mirrors the table between
 * `<!-- upstream-sync:start -->` and `<!-- upstream-sync:end -->`.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export type UpstreamState = {
  upstream: string
  branch: string
  syncedCommit: string | null
  syncedAt: string | null
  checkedAt: string | null
  latestCommit: string | null
  latestAt: string | null
  notes?: string
}

export const DEFAULT_UPSTREAM = "https://github.com/anomalyco/opencode.git"
export const DEFAULT_BRANCH = "dev"
export const STATE_FILE = ".upstream-sync.json"
export const VENDOR_FILE = "VENDOR.md"
export const TABLE_START = "<!-- upstream-sync:start -->"
export const TABLE_END = "<!-- upstream-sync:end -->"

export function statePath(root: string): string {
  return path.join(root, STATE_FILE)
}

export function vendorPath(root: string): string {
  return path.join(root, VENDOR_FILE)
}

export function defaultState(): UpstreamState {
  return {
    upstream: DEFAULT_UPSTREAM,
    branch: DEFAULT_BRANCH,
    syncedCommit: null,
    syncedAt: null,
    checkedAt: null,
    latestCommit: null,
    latestAt: null,
    notes:
      "Fork history is squashed. Match anchor files against upstream (see VENDOR.md), then record the base commit with `bun script/upstream-sync.ts record <sha>`.",
  }
}

export function loadState(root: string): UpstreamState {
  const base = defaultState()
  try {
    const parsed = JSON.parse(readFileSync(statePath(root), "utf8")) as Partial<UpstreamState>
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return base
    return {
      upstream: typeof parsed.upstream === "string" && parsed.upstream ? parsed.upstream : base.upstream,
      branch: typeof parsed.branch === "string" && parsed.branch ? parsed.branch : base.branch,
      syncedCommit: typeof parsed.syncedCommit === "string" ? parsed.syncedCommit : null,
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : null,
      checkedAt: typeof parsed.checkedAt === "string" ? parsed.checkedAt : null,
      latestCommit: typeof parsed.latestCommit === "string" ? parsed.latestCommit : null,
      latestAt: typeof parsed.latestAt === "string" ? parsed.latestAt : null,
      ...(typeof parsed.notes === "string" ? { notes: parsed.notes } : {}),
    }
  } catch {
    return base
  }
}

export function saveState(root: string, state: UpstreamState): void {
  writeFileSync(statePath(root), JSON.stringify(state, null, 2) + "\n", "utf8")
}

function cell(value: string | null | undefined): string {
  return value && value.length > 0 ? value.replace(/\|/g, "\\|") : "not recorded"
}

export function renderTable(state: UpstreamState): string {
  return [
    "| | |",
    "| --- | --- |",
    `| Upstream | ${cell(state.upstream)} |`,
    `| Branch | ${cell(state.branch)} |`,
    `| Last synced upstream commit | ${cell(state.syncedCommit)} |`,
    `| Last synced at | ${cell(state.syncedAt)} |`,
    `| Latest upstream commit seen | ${cell(state.latestCommit)} |`,
    `| Latest upstream commit date | ${cell(state.latestAt)} |`,
    `| Last checked at | ${cell(state.checkedAt)} |`,
  ].join("\n")
}

export function updateVendorDoc(root: string, state: UpstreamState): boolean {
  const file = vendorPath(root)
  if (!existsSync(file)) return false
  const current = readFileSync(file, "utf8")
  const start = current.indexOf(TABLE_START)
  const end = current.indexOf(TABLE_END)
  if (start === -1 || end === -1 || end < start) return false
  const next = `${current.slice(0, start + TABLE_START.length)}\n${renderTable(state)}\n${current.slice(end)}`
  if (next === current) return false
  writeFileSync(file, next, "utf8")
  return true
}

function git(root: string, args: string[], allowFail = false): { ok: boolean; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
  const stdout = Buffer.from(proc.stdout).toString("utf8").trim()
  const stderr = Buffer.from(proc.stderr).toString("utf8").trim()
  if (proc.exitCode !== 0 && !allowFail) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${stderr || stdout}`)
  }
  return { ok: proc.exitCode === 0, stdout, stderr }
}

export function parseLsRemote(output: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const sha = line.split(/\s+/)[0]?.trim()
    if (sha && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
  }
  return null
}

export function normalizeSha(value: string): string | null {
  const sha = value.trim().toLowerCase()
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha : null
}

export function resolveUpstreamHead(root: string, upstream: string, branch: string): { sha: string; date?: string } | null {
  const ls = git(root, ["ls-remote", "--heads", upstream, branch], true)
  if (!ls.ok) throw new Error(`Could not reach upstream ${upstream}: ${ls.stderr || ls.stdout}`)
  const sha = parseLsRemote(ls.stdout)
  if (!sha) return null
  const date = git(root, ["show", "-s", "--format=%cI", sha], true)
  return { sha, ...(date.ok && date.stdout ? { date: date.stdout.split(/\r?\n/)[0] } : {}) }
}

export function checkState(
  root: string,
  state: UpstreamState,
  options: { offline?: boolean } = {},
): { state: UpstreamState; changed: boolean; commitsBehind?: number; error?: string } {
  if (options.offline) return { state, changed: false }
  const head = resolveUpstreamHead(root, state.upstream, state.branch)
  if (!head) return { state, changed: false, error: `Branch ${state.branch} was not found upstream.` }
  const changed = state.latestCommit !== head.sha
  const next: UpstreamState = {
    ...state,
    checkedAt: new Date().toISOString(),
    latestCommit: head.sha,
    ...(head.date ? { latestAt: head.date } : {}),
  }
  let commitsBehind: number | undefined
  if (next.syncedCommit) {
    const count = git(root, ["rev-list", "--count", `${next.syncedCommit}..${head.sha}`], true)
    if (count.ok && /^\d+$/.test(count.stdout)) commitsBehind = Number(count.stdout)
  }
  return { state: next, changed, commitsBehind }
}

export function recordState(
  root: string,
  state: UpstreamState,
  shaInput: string,
): { state: UpstreamState; error?: string } {
  const normalized = normalizeSha(shaInput)
  if (!normalized) return { state, error: `Invalid commit: ${shaInput}` }
  const resolved = git(root, ["rev-parse", "--verify", `${normalized}^{commit}`], true)
  const sha = resolved.ok ? resolved.stdout.trim().toLowerCase() : normalized
  const date = git(root, ["show", "-s", "--format=%cI", sha], true)
  const now = new Date().toISOString()
  const next: UpstreamState = {
    ...state,
    syncedCommit: sha,
    syncedAt: date.ok && date.stdout ? date.stdout.split(/\r?\n/)[0]! : now,
    checkedAt: state.checkedAt ?? now,
    ...(state.latestCommit ? {} : { latestCommit: sha }),
  }
  return { state: next }
}

function printHelp() {
  console.log(`LarpCode upstream sync tracking

Usage:
  bun script/upstream-sync.ts status [--offline] [--json]
  bun script/upstream-sync.ts check [--offline] [--json]
  bun script/upstream-sync.ts record <upstream-sha> [--json]

Options:
  --offline   Do not contact upstream; use the recorded state only
  --json      Print machine-readable JSON
  -h, --help  Show this help

The upstream repository and branch default to ${DEFAULT_UPSTREAM} (${DEFAULT_BRANCH}) and
can be overridden with LARPCODE_UPSTREAM_URL / LARPCODE_UPSTREAM_BRANCH.`)
}

function summaryLines(state: UpstreamState, extra: { changed?: boolean; commitsBehind?: number; error?: string } = {}) {
  const lines = [
    "LarpCode upstream sync",
    `  upstream    ${state.upstream}`,
    `  branch      ${state.branch}`,
    `  synced      ${state.syncedCommit ?? "not recorded"}`,
    `  synced at   ${state.syncedAt ?? "not recorded"}`,
    `  latest      ${state.latestCommit ?? "not recorded"}`,
    `  latest at   ${state.latestAt ?? "not recorded"}`,
    `  checked at  ${state.checkedAt ?? "not recorded"}`,
  ]
  if (extra.changed) lines.push("  status      upstream moved since the last check")
  else if (state.latestCommit && state.checkedAt) lines.push("  status      no change since the last check")
  if (extra.commitsBehind !== undefined) lines.push(`  behind      ${extra.commitsBehind} commit(s)`)
  if (extra.error) lines.push(`  error       ${extra.error}`)
  if (state.syncedCommit && state.latestCommit && state.syncedCommit !== state.latestCommit) {
    lines.push("", "Run the manual sync steps in VENDOR.md, then record the new base commit.")
  } else if (!state.syncedCommit) {
    lines.push("", "Match anchor files against upstream (see VENDOR.md), then record the base commit.")
  }
  return lines
}

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes("-h") || argv.includes("--help")) {
    printHelp()
    return
  }
  const json = argv.includes("--json")
  const offline = argv.includes("--offline")
  const positional = argv.filter((arg) => !arg.startsWith("-"))
  const command = positional[0] ?? "status"
  const root = process.cwd()
  let state = loadState(root)
  state = {
    ...state,
    upstream: process.env.LARPCODE_UPSTREAM_URL || state.upstream,
    branch: process.env.LARPCODE_UPSTREAM_BRANCH || state.branch,
  }

  if (command === "status" || command === "check") {
    let extra: { changed?: boolean; commitsBehind?: number; error?: string } = {}
    if (command === "check") {
      const result = checkState(root, state, { offline })
      state = result.state
      extra = {
        ...(result.changed ? { changed: true } : {}),
        ...(result.commitsBehind !== undefined ? { commitsBehind: result.commitsBehind } : {}),
        ...(result.error ? { error: result.error } : {}),
      }
      if (!result.error) {
        saveState(root, state)
        updateVendorDoc(root, state)
      }
    }
    if (json) console.log(JSON.stringify({ ok: !extra.error, state, ...extra }, null, 2))
    else console.log(summaryLines(state, extra).join("\n"))
    if (extra.error) process.exitCode = 1
    return
  }

  if (command === "record") {
    const sha = positional[1]
    if (!sha) throw new Error("Usage: bun script/upstream-sync.ts record <upstream-sha>")
    const result = recordState(root, state, sha)
    if (result.error) throw new Error(result.error)
    state = result.state
    saveState(root, state)
    updateVendorDoc(root, state)
    if (json) console.log(JSON.stringify({ ok: true, state }, null, 2))
    else console.log(summaryLines(state).join("\n"))
    return
  }

  throw new Error(`Unknown command: ${command}`)
}

if (import.meta.main) {
  try {
    main()
  } catch (cause) {
    console.error(cause instanceof Error ? cause.message : String(cause))
    process.exitCode = 1
  }
}
