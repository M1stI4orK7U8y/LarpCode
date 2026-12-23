#!/usr/bin/env bun
// Downloads the third-party binaries the installer/desktop packages and
// standalone CLI builds bundle: Tor, curl-impersonate, and the app-scoped
// WARP helpers (wireproxy + wgcf + usque) with their license files.
//
// Usage:
//   bun run script/fetch-installer-deps.ts [--target=<target>]
//
// Targets: windows-x64 (default), linux-x64, linux-arm64, darwin-x64,
// darwin-arm64. Each target stages the same layout under installer/deps with
// target-specific binaries (Tor, curl-impersonate, wireproxy, wgcf, usque,
// geoip, and licenses). LARPCODE_INSTALLER_DEPS_TARGET is an equivalent
// environment override.
//
// Optional overrides:
//   TOR_EXPERT_URL              URL of a Tor Expert Bundle .tar.gz
//   CURL_IMPERSONATE_URL        URL of a lexiforest/curl-impersonate .tar.gz/.zip
//   TOR_EXPERT_SHA256           expected sha256 for an overridden Tor archive
//   CURL_IMPERSONATE_SHA256     expected sha256 for an overridden curl archive
//
// Defaults come from the shared pinned manifest
// (packages/util/src/larpcode-egress-manifest.ts), so bundled and runtime
// installs verify the same URLs and SHA-256 values. The release workflow can
// override Tor/curl-impersonate from repository variables when a newer binary
// is reviewed.
import { $ } from "bun"
import { chmod, cp, mkdir, readdir, rm, stat } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import {
  installerDepsExecutables,
  installerDepsExpectations,
  installerDepsPins,
  parseInstallerDepsTarget,
  verifyInstallerDeps,
  type InstallerDepsTarget,
} from "../packages/util/src/larpcode-installer-deps"
import { extractZip } from "../packages/util/src/larpcode-deps-install"

const root = path.resolve(import.meta.dir, "..")
process.chdir(root)

function targetArg() {
  const args = process.argv.slice(2)
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg.startsWith("--target=")) return arg.slice("--target=".length)
    if (arg === "--target") return args[index + 1]
  }
  return process.env.LARPCODE_INSTALLER_DEPS_TARGET
}

const target: InstallerDepsTarget = parseInstallerDepsTarget(targetArg())
const isWindows = target === "windows-x64"
const pins = installerDepsPins(target)
const { wireproxy, wgcf, usque, tor, impersonate, licenses } = pins

// dist.torproject.org only keeps the current stable release, so a pinned
// version disappears as soon as Tor ships an update. The package archive keeps
// every release at a stable URL, which is why the manifest points there.
const torUrl = process.env.TOR_EXPERT_URL || tor.url
const torSha256 = process.env.TOR_EXPERT_SHA256 || (torUrl === tor.url ? tor.sha256 : undefined)

// curl-impersonate is staged for every supported target from the shared
// manifest; a missing binary only disables the browser TLS fingerprint for
// opencode.ai requests at runtime.
const curlUrl = process.env.CURL_IMPERSONATE_URL || impersonate.url
const curlSha256 =
  process.env.CURL_IMPERSONATE_SHA256 || (curlUrl === impersonate.url ? impersonate.sha256 : undefined)

const work = path.join(root, "installer", ".deps-download")
await rm(work, { recursive: true, force: true })
await mkdir(work, { recursive: true })

async function download(url: string, name: string, expected?: string) {
  const target = path.join(work, name)
  const resp = await fetch(url)
  if (!resp.ok) throw new Error(`download failed ${resp.status}: ${url}`)
  const bytes = new Uint8Array(await resp.arrayBuffer())
  if (expected) {
    const actual = createHash("sha256").update(bytes).digest("hex")
    if (actual !== expected.toLowerCase()) throw new Error(`sha256 mismatch for ${url}: ${actual}`)
  }
  await Bun.write(target, bytes)
  return target
}

async function find(dir: string, match: (name: string) => boolean): Promise<string | undefined> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await find(full, match)
      if (nested) return nested
    } else if (match(entry.name)) {
      return full
    }
  }
  return undefined
}

async function extract(archive: string, into: string) {
  await mkdir(into, { recursive: true })
  if (archive.endsWith(".zip")) {
    const entries = extractZip(Buffer.from(await Bun.file(archive).arrayBuffer()))
    for (const entry of entries) {
      const target = path.join(into, ...entry.path.split("/"))
      await mkdir(path.dirname(target), { recursive: true })
      await Bun.write(target, entry.data)
    }
  } else {
    await $`tar -xzf ${archive} -C ${into}`
  }
}

async function exists(target: string) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function makeExecutable(file: string) {
  if (isWindows) return
  await chmod(file, 0o755)
}

// Tor Expert Bundle (all targets).
const torArchive = await download(torUrl, "tor-expert-bundle.tar.gz", torSha256)
await extract(torArchive, path.join(work, "tor"))
const torBinary = await find(path.join(work, "tor"), (name) => name === tor.binary)
if (!torBinary) throw new Error(`${tor.binary} not found in the Tor Expert Bundle`)
const geoip = await find(path.join(work, "tor"), (name) => name === "geoip")
const geoip6 = await find(path.join(work, "tor"), (name) => name === "geoip6")
await rm("installer/deps/tor", { recursive: true, force: true })
await mkdir("installer/deps/tor", { recursive: true })
if (isWindows) {
  await cp(torBinary, "installer/deps/tor/tor.exe")
  if (geoip) await cp(geoip, "installer/deps/tor/geoip")
  if (geoip6) await cp(geoip6, "installer/deps/tor/geoip6")
} else {
  // POSIX Tor Expert Bundles ship shared libraries beside the tor binary.
  const torDir = path.dirname(torBinary)
  for (const entry of await readdir(torDir, { withFileTypes: true })) {
    await cp(path.join(torDir, entry.name), path.join("installer/deps/tor", entry.name), { recursive: true })
  }
  if (geoip) await cp(geoip, "installer/deps/tor/geoip")
  if (geoip6) await cp(geoip6, "installer/deps/tor/geoip6")
  await makeExecutable("installer/deps/tor/tor")
}

// curl-impersonate (all targets, with its upstream LICENSE).
const curlArchive = await download(
  curlUrl,
  curlUrl.endsWith(".zip") ? "curl-impersonate.zip" : "curl-impersonate.tar.gz",
  curlSha256,
)
await extract(curlArchive, path.join(work, "curl"))
const curlExe = await find(path.join(work, "curl"), (name) => name === impersonate.binary)
if (!curlExe) throw new Error(`${impersonate.binary} not found in the archive`)
const license = await find(path.join(work, "curl"), (name) => name.toUpperCase() === "LICENSE")
if (!license || !(await exists(license))) throw new Error("curl-impersonate LICENSE not found in the archive")
await rm("installer/deps/impersonate", { recursive: true, force: true })
await mkdir("installer/deps/impersonate", { recursive: true })
await cp(curlExe, path.join("installer/deps/impersonate", impersonate.binary))
await cp(license, "installer/deps/impersonate/LICENSE")

// App-scoped WARP helpers: wireproxy (tar.gz archive) + wgcf (single binary) +
// usque (zip archive), with the upstream license files fetched from the pinned
// release tags.
const wireproxyArchive = await download(wireproxy.url, "wireproxy.tar.gz", wireproxy.sha256)
await extract(wireproxyArchive, path.join(work, "wireproxy"))
const wireproxyExe = await find(path.join(work, "wireproxy"), (name) => name === wireproxy.binary)
if (!wireproxyExe) throw new Error(`${wireproxy.binary} not found in ${wireproxy.url}`)
const wgcfExe = await download(wgcf.url, "wgcf.bin", wgcf.sha256)
const usqueArchive = await download(usque.url, "usque.zip", usque.sha256)
await extract(usqueArchive, path.join(work, "usque"))
const usqueExe = await find(path.join(work, "usque"), (name) => name === usque.binary)
if (!usqueExe) throw new Error(`${usque.binary} not found in ${usque.url}`)
const wireproxyLicense = await download(licenses.wireproxy.url, "wireproxy.LICENSE", licenses.wireproxy.sha256)
const wgcfLicense = await download(licenses.wgcf.url, "wgcf.LICENSE", licenses.wgcf.sha256)
const usqueLicense = await download(licenses.usque.url, "usque.LICENSE", licenses.usque.sha256)

await rm("installer/deps/warp", { recursive: true, force: true })
await mkdir("installer/deps/warp", { recursive: true })
await cp(wireproxyExe, path.join("installer/deps/warp", wireproxy.binary))
await cp(wireproxyLicense, "installer/deps/warp/LICENSE.wireproxy")
await cp(wgcfExe, path.join("installer/deps/warp", wgcf.binary))
await cp(wgcfLicense, "installer/deps/warp/LICENSE.wgcf")
await cp(usqueExe, path.join("installer/deps/warp", usque.binary))
await cp(usqueLicense, "installer/deps/warp/LICENSE.usque")
for (const file of installerDepsExecutables(target)) await makeExecutable(path.join("installer/deps", file))

const problems = await verifyInstallerDeps("installer/deps", installerDepsExpectations(target))
if (problems.length > 0) {
  throw new Error(["installer deps failed verification:", ...problems.map((problem) => `  - ${problem}`)].join("\n"))
}

await rm(work, { recursive: true, force: true })
console.log(`installer deps ready under installer/deps (${target})`)
