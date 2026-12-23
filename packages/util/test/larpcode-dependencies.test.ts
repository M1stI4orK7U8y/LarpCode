import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { IMPERSONATE_VERSION, resolveAsset } from "../src/larpcode-egress-manifest.js"
import { findImpersonate, findTor, inspect, resolveDependency } from "../src/larpcode-dependencies.js"

const binaryName = process.platform === "win32" ? "curl-impersonate.exe" : "curl-impersonate"
const torName = process.platform === "win32" ? "tor.exe" : "tor"
const envKeys = [
  "PATH",
  "LARPCODE_TOR_BIN",
  "LARPCODE_CURL_IMPERSONATE",
  "LARPCODE_WIREPROXY_BIN",
  "LARPCODE_WGCF_BIN",
  "LARPCODE_USQUE_BIN",
  "XDG_DATA_HOME",
] as const

let root: string
let saved = new Map<string, string | undefined>()
let hadResourcesPath = false
let savedResourcesPath: string | undefined

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-deps-test-"))
  saved = new Map(envKeys.map((key) => [key, process.env[key]]))
  hadResourcesPath = "resourcesPath" in process
  savedResourcesPath = (process as { resourcesPath?: string }).resourcesPath
  for (const key of ["LARPCODE_TOR_BIN", "LARPCODE_CURL_IMPERSONATE", "LARPCODE_WIREPROXY_BIN", "LARPCODE_WGCF_BIN", "LARPCODE_USQUE_BIN"]) {
    delete process.env[key]
  }
  process.env.PATH = ""
  process.env.XDG_DATA_HOME = path.join(root, "xdg")
  delete (process as { resourcesPath?: string }).resourcesPath
})

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (hadResourcesPath) (process as { resourcesPath?: string }).resourcesPath = savedResourcesPath
  else delete (process as { resourcesPath?: string }).resourcesPath
  fs.rmSync(root, { recursive: true, force: true })
})

function write(file: string, content = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

function managedImpersonate(version = IMPERSONATE_VERSION) {
  const asset = resolveAsset("impersonate")!
  const dir = path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate", version)
  const binary = write(path.join(dir, asset.binary), "binary")
  write(
    path.join(dir, "manifest.json"),
    JSON.stringify({ id: "impersonate", version, sha256: asset.sha256 }),
  )
  return binary
}

function bundledImpersonate() {
  const resources = path.join(root, "resources")
  ;(process as { resourcesPath?: string }).resourcesPath = resources
  return write(path.join(resources, "deps", "impersonate", binaryName), "binary")
}

// Linux installs provide these helpers from system packages on PATH (for
// example Arch's `tor`) instead of bundling them next to the executable.
describe("larpcode dependencies on PATH", () => {
  test("findTor and findImpersonate fall back to PATH", () => {
    const tor = write(path.join(root, "path-bin", torName))
    const impersonate = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(tor)

    expect(findTor()).toBe(tor)
    expect(findImpersonate()).toBe(impersonate)
    expect(resolveDependency("impersonate")).toEqual({ path: impersonate, source: "path" })
  })

  test("explicit overrides win over PATH", () => {
    const tor = write(path.join(root, "custom-tor"))
    const impersonate = write(path.join(root, "custom-curl-impersonate"))
    process.env.LARPCODE_TOR_BIN = tor
    process.env.LARPCODE_CURL_IMPERSONATE = impersonate

    expect(findTor()).toBe(tor)
    expect(findImpersonate()).toBe(impersonate)
    expect(resolveDependency("impersonate")).toEqual({ path: impersonate, source: "env" })
  })

  test("an explicit missing env path fails closed instead of falling back", () => {
    write(path.join(root, "path-bin", torName))
    write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.join(root, "path-bin")
    const missingTor = path.join(root, "missing-tor")
    const missingImpersonate = path.join(root, "missing-curl-impersonate")
    process.env.LARPCODE_TOR_BIN = missingTor
    process.env.LARPCODE_CURL_IMPERSONATE = missingImpersonate

    expect(resolveDependency("tor")).toEqual({ reason: "invalid-env", envValue: missingTor })
    expect(resolveDependency("impersonate")).toEqual({
      reason: "invalid-env",
      envValue: missingImpersonate,
    })
    expect(findTor()).toBeUndefined()
    expect(findImpersonate()).toBeUndefined()
  })
})

describe("usque dependency resolution", () => {
  test("resolves env -> bundled -> managed -> PATH and fails closed for invalid env", () => {
    const binaryName = process.platform === "win32" ? "usque.exe" : "usque"
    const pathBinary = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(pathBinary)
    const asset = resolveAsset("usque")!
    const managedDir = path.join(root, "xdg", "opencode", "larpcode", "deps", "usque", asset.version)
    const managed = write(path.join(managedDir, asset.binary), "binary")
    write(path.join(managedDir, "manifest.json"), JSON.stringify({ id: "usque", version: asset.version, sha256: asset.sha256 }))
    const resources = path.join(root, "resources")
    ;(process as { resourcesPath?: string }).resourcesPath = resources
    const bundled = write(path.join(resources, "deps", "warp", asset.binary), "binary")
    const envBinary = write(path.join(root, "custom-usque", asset.binary), "binary")

    process.env.LARPCODE_USQUE_BIN = envBinary
    expect(resolveDependency("usque")).toEqual({ path: envBinary, source: "env" })

    delete process.env.LARPCODE_USQUE_BIN
    expect(resolveDependency("usque")).toEqual({ path: bundled, source: "bundled" })

    delete (process as { resourcesPath?: string }).resourcesPath
    expect(resolveDependency("usque")).toEqual({ path: managed, source: "managed" })

    fs.rmSync(managedDir, { recursive: true, force: true })
    expect(resolveDependency("usque")).toEqual({ path: pathBinary, source: "path" })

    const missing = path.join(root, "missing-usque")
    process.env.LARPCODE_USQUE_BIN = missing
    expect(resolveDependency("usque")).toEqual({ reason: "invalid-env", envValue: missing })
    expect(inspect().dependencies.find((dependency) => dependency.id === "usque")).toMatchObject({
      installed: false,
      detail: `LARPCODE_USQUE_BIN points to ${missing}, which does not exist (explicit override fails closed).`,
    })
  })
})

describe("curl-impersonate resolution", () => {
  test("resolves env -> bundled -> managed -> PATH in order", () => {
    const pathBinary = write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.dirname(pathBinary)
    const managed = managedImpersonate()
    const bundled = bundledImpersonate()
    const envBinary = write(path.join(root, "custom", binaryName))
    process.env.LARPCODE_CURL_IMPERSONATE = envBinary

    expect(resolveDependency("impersonate")).toEqual({ path: envBinary, source: "env" })

    delete process.env.LARPCODE_CURL_IMPERSONATE
    expect(resolveDependency("impersonate")).toEqual({ path: bundled, source: "bundled" })

    delete (process as { resourcesPath?: string }).resourcesPath
    expect(resolveDependency("impersonate")).toEqual({ path: managed, source: "managed" })

    fs.rmSync(path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate"), {
      recursive: true,
      force: true,
    })
    expect(resolveDependency("impersonate")).toEqual({ path: pathBinary, source: "path" })
  })

  test("disable values block every fallback", () => {
    write(path.join(root, "path-bin", binaryName))
    process.env.PATH = path.join(root, "path-bin")
    bundledImpersonate()
    managedImpersonate()

    for (const value of ["", "0", "none", "NONE"]) {
      process.env.LARPCODE_CURL_IMPERSONATE = value
      expect(resolveDependency("impersonate"), value).toEqual({ reason: "disabled", envValue: value })
      expect(findImpersonate(), value).toBeUndefined()
    }
  })

  test("ignores managed installs whose marker does not match id, version, and sha256", () => {
    const asset = resolveAsset("impersonate")!
    const managed = managedImpersonate()
    const marker = path.join(path.dirname(managed), "manifest.json")
    const pathBinary = write(path.join(root, "path-bin", binaryName), "binary")
    process.env.PATH = path.dirname(pathBinary)

    fs.writeFileSync(marker, JSON.stringify({ id: "wireproxy", version: asset.version, sha256: asset.sha256 }))
    expect(resolveDependency("impersonate")).toEqual({ path: pathBinary, source: "path" })

    process.env.PATH = ""
    expect(resolveDependency("impersonate")).toEqual({ reason: "missing" })
  })

  test("inspect reports managed markers, disabled overrides, invalid overrides, and missing hints", () => {
    const managed = managedImpersonate()
    let report = inspect()
    expect(report.dependencies.map((dependency) => dependency.id)).toEqual([
      "wireproxy",
      "wgcf",
      "usque",
      "tor",
      "impersonate",
    ])
    let impersonate = report.dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({
      installed: true,
      version: IMPERSONATE_VERSION,
      path: managed,
      detail: `${managed} (managed)`,
      hint: "opencode.ai requests carry a browser TLS fingerprint.",
    })

    process.env.LARPCODE_CURL_IMPERSONATE = "none"
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({ installed: false })
    expect(impersonate.path).toBeUndefined()
    expect(impersonate.detail).toContain("disabled by LARPCODE_CURL_IMPERSONATE=none")
    expect(impersonate.hint).toContain("Unset LARPCODE_CURL_IMPERSONATE")

    const missing = path.join(root, "missing-binary")
    process.env.LARPCODE_CURL_IMPERSONATE = missing
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({ installed: false })
    expect(impersonate.detail).toContain(`LARPCODE_CURL_IMPERSONATE points to ${missing}, which does not exist`)
    expect(impersonate.hint).toContain("does not fall back to another binary")

    delete process.env.LARPCODE_CURL_IMPERSONATE
    fs.rmSync(path.join(root, "xdg", "opencode", "larpcode", "deps", "impersonate"), {
      recursive: true,
      force: true,
    })
    impersonate = inspect().dependencies.find((dependency) => dependency.id === "impersonate")!
    expect(impersonate).toMatchObject({
      installed: false,
      detail: "curl-impersonate was not found (bundled, managed install, or PATH).",
    })
    expect(impersonate.hint).toContain(`pinned curl-impersonate ${IMPERSONATE_VERSION}`)
    expect(impersonate.hint).toContain('LARPCODE_CURL_IMPERSONATE (or "" / 0 / none to disable)')
  })
})
