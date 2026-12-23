import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  bundledDepsFilter,
  bundledDepsTarget,
  macBundledBinaries,
  markBundledDepsExecutable,
  prepareBundledDeps,
} from "./bundled-deps"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-bundled-deps-test-"))

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe("bundled desktop egress dependencies", () => {
  test.each([
    { os: "win32", cpu: "x64", target: "windows-x64" },
    { os: "linux", cpu: "x64", target: "linux-x64" },
    { os: "linux", cpu: "arm64", target: "linux-arm64" },
    { os: "darwin", cpu: "x64", target: "darwin-x64" },
    { os: "darwin", cpu: "arm64", target: "darwin-arm64" },
    { os: "win32", cpu: "arm64", target: undefined },
  ])("$os/$cpu maps to $target", ({ os, cpu, target }) => {
    expect(bundledDepsTarget({ os, cpu })).toBe(target)
    expect(bundledDepsFilter()).toEqual(["warp/**", "tor/**", "impersonate/**"])
  })

  test("skips validation when no bundled deps were copied", async () => {
    const resources = path.join(root, "empty")
    fs.mkdirSync(resources, { recursive: true })
    await expect(prepareBundledDeps(resources, "linux-x64")).resolves.toBeUndefined()
    await expect(prepareBundledDeps(resources, undefined)).resolves.toBeUndefined()
  })

  test("rejects a wrong-platform or incomplete deps tree with the fetch instruction", async () => {
    const resources = path.join(root, "wrong-platform")
    fs.mkdirSync(path.join(resources, "deps", "warp"), { recursive: true })
    fs.writeFileSync(path.join(resources, "deps", "warp", "wireproxy.exe"), "windows")
    fs.writeFileSync(path.join(resources, "deps", "warp", "wgcf.exe"), "windows")

    await expect(prepareBundledDeps(resources, "linux-x64")).rejects.toThrow(
      /Bundled egress dependencies for linux-x64 are incomplete[\s\S]*warp\/wireproxy is missing[\s\S]*--target=linux-x64/,
    )
  })

  test("lists macOS signing binaries only when the macOS deps were staged", () => {
    const dir = path.join(root, "mac-signing")
    expect(macBundledBinaries(dir, undefined)).toBeUndefined()
    expect(macBundledBinaries(dir, "windows-x64")).toBeUndefined()
    expect(macBundledBinaries(dir, "darwin-arm64")).toBeUndefined()

    for (const file of ["warp/wireproxy", "warp/wgcf", "tor/tor", "impersonate/curl-impersonate"]) {
      const target = path.join(dir, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, "binary")
    }

    expect(macBundledBinaries(dir, "darwin-arm64")).toEqual([
      "Contents/Resources/deps/warp/wireproxy",
      "Contents/Resources/deps/warp/wgcf",
      "Contents/Resources/deps/tor/tor",
      "Contents/Resources/deps/impersonate/curl-impersonate",
    ])
    expect(macBundledBinaries(dir, "linux-x64")).toBeUndefined()
  })

  test.skipIf(process.platform === "win32")("marks bundled POSIX binaries executable", async () => {
    const resources = path.join(root, "posix")
    const files = ["warp/wireproxy", "warp/wgcf", "tor/tor", "impersonate/curl-impersonate"]

    for (const file of files) {
      const target = path.join(resources, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, "binary")
      fs.chmodSync(target, 0o644)
    }

    await markBundledDepsExecutable(resources, "linux-arm64")

    for (const file of files) expect(fs.statSync(path.join(resources, file)).mode & 0o111).toBe(0o111)
  })
})
