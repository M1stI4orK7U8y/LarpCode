// Runtime auto-install for LarpCode's app-scoped egress dependencies.
// Downloads pinned GitHub/Tor archive assets over HTTPS, verifies SHA256,
// extracts tar.gz safely without external tools, and installs atomically under
// <data>/opencode/larpcode/deps/<id>/<version>/ without admin rights.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { gunzipSync, inflateRawSync } from "node:zlib"
import { dependencyEnv, resolveAsset, type EgressAsset, type EgressDependencyID, missingAssetMessage } from "./larpcode-egress-manifest.js"
import { larpcodeDataDir, rawFetch, writeDiag } from "./larpcode-egress-state.js"

export type InstallResult =
  | { readonly ok: true; readonly path: string; readonly asset: EgressAsset }
  | { readonly ok: false; readonly error: string; readonly asset?: EgressAsset }

export type InstallOptions = {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
  readonly root?: string
}

type TarEntry = { readonly path: string; readonly data: Buffer }

function parseOctal(buffer: Buffer): number {
  const raw = buffer.toString("ascii").replace(/\0.*$/, "").trim()
  if (!raw) return 0
  if (/^[0-7]+$/.test(raw)) return parseInt(raw, 8)
  return Number.parseInt(raw, 8) || 0
}

function parseString(buffer: Buffer): string {
  const end = buffer.indexOf(0)
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString("utf8")
}

function safeTarPath(input: string): string {
  if (!input || input.includes("\0")) throw new Error("archive entry has an empty or invalid path")
  if (input.startsWith("/") || input.startsWith("\\") || /^[A-Za-z]:/.test(input))
    throw new Error(`archive entry is absolute: ${input}`)
  const parts = input.replace(/\\/g, "/").split("/")
  const clean: string[] = []
  for (const part of parts) {
    if (!part || part === ".") continue
    if (part === "..") throw new Error(`archive entry escapes target: ${input}`)
    clean.push(part)
  }
  if (clean.length === 0) throw new Error(`archive entry has no file name: ${input}`)
  return clean.join("/")
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8")
  for (const line of text.split("\n")) {
    const space = line.indexOf(" ")
    if (space <= 0) continue
    const length = Number(line.slice(0, space))
    const body = line.slice(space + 1)
    const rest = body.slice(0, length - space - 1)
    if (!rest.startsWith("path=")) continue
    return rest.slice("path=".length)
  }
  return undefined
}

// Minimal ustar reader. Rejects symlinks, hard links, devices, FIFOs and any
// path escaping the extraction root. Returns regular files in memory.
export function extractTarGz(data: Buffer): TarEntry[] {
  const tar = gunzipSync(data)
  const entries: TarEntry[] = []
  let offset = 0
  let longName: string | undefined
  let paxPath: string | undefined
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = parseString(header.subarray(0, 100))
    const prefix = parseString(header.subarray(345, 500))
    const size = parseOctal(header.subarray(124, 136))
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) throw new Error("archive entry is truncated")
    const body = Buffer.from(tar.subarray(dataStart, dataEnd))
    offset = dataStart + Math.ceil(size / 512) * 512

    if (type === "L") {
      longName = parseString(body)
      continue
    }
    if (type === "K") continue
    if (type === "x") {
      paxPath = parsePaxPath(body) ?? paxPath
      continue
    }
    if (type === "g") continue
    if (type === "5") {
      safeTarPath(longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name))
      longName = undefined
      paxPath = undefined
      continue
    }
    if (type !== "0" && type !== "\0") throw new Error(`archive contains unsupported entry type: ${type}`)

    const rawPath = longName ?? paxPath ?? (prefix ? `${prefix}/${name}` : name)
    longName = undefined
    paxPath = undefined
    const safePath = safeTarPath(rawPath)
    if (entries.some((entry) => entry.path === safePath)) throw new Error(`archive contains duplicate entry: ${safePath}`)
    entries.push({ path: safePath, data: body })
  }
  return entries
}

const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_LOCAL_SIGNATURE = 0x04034b50

// Minimal zip reader (stored + deflate). Rejects encrypted entries, zip64,
// symlinks, directories with traversal, and any path escaping the root.
export function extractZip(data: Buffer): TarEntry[] {
  let eocd = -1
  const min = Math.max(0, data.length - 65_557)
  for (let offset = data.length - 22; offset >= min; offset--) {
    if (data.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd === -1) throw new Error("archive is not a valid zip file")
  const count = data.readUInt16LE(eocd + 10)
  const directoryOffset = data.readUInt32LE(eocd + 16)
  if (directoryOffset === 0xffffffff || count === 0xffff)
    throw new Error("zip64 archives are not supported")
  const entries: TarEntry[] = []
  const seen = new Set<string>()
  let cursor = directoryOffset
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > data.length || data.readUInt32LE(cursor) !== ZIP_CENTRAL_SIGNATURE)
      throw new Error("zip central directory is corrupt")
    const flags = data.readUInt16LE(cursor + 8)
    if ((flags & 0x1) !== 0) throw new Error("zip contains encrypted entries")
    const method = data.readUInt16LE(cursor + 10)
    const compressedSize = data.readUInt32LE(cursor + 20)
    const uncompressedSize = data.readUInt32LE(cursor + 24)
    const nameLength = data.readUInt16LE(cursor + 28)
    const extraLength = data.readUInt16LE(cursor + 30)
    const commentLength = data.readUInt16LE(cursor + 32)
    const externalAttributes = data.readUInt32LE(cursor + 38)
    const localOffset = data.readUInt32LE(cursor + 42)
    const nameStart = cursor + 46
    const nameEnd = nameStart + nameLength
    if (nameEnd > data.length) throw new Error("zip central directory is corrupt")
    const rawName = data.subarray(nameStart, nameEnd).toString("utf8")
    cursor = nameEnd + extraLength + commentLength

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff)
      throw new Error("zip64 archives are not supported")
    const unixMode = (externalAttributes >>> 16) & 0xffff
    if ((unixMode & 0xf000) === 0xa000) throw new Error(`archive contains a symlink: ${rawName}`)
    if (rawName.endsWith("/") || (unixMode & 0xf000) === 0x4000) {
      safeTarPath(rawName)
      continue
    }

    const safePath = safeTarPath(rawName)
    if (seen.has(safePath)) throw new Error(`archive contains duplicate entry: ${safePath}`)
    seen.add(safePath)

    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE)
      throw new Error("zip local header is corrupt")
    const localNameLength = data.readUInt16LE(localOffset + 26)
    const localExtraLength = data.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > data.length) throw new Error("archive entry is truncated")
    const compressed = data.subarray(dataStart, dataEnd)
    let body: Buffer
    if (method === 0) body = Buffer.from(compressed)
    else if (method === 8) body = inflateRawSync(compressed)
    else throw new Error(`archive uses unsupported compression method: ${method}`)
    if (body.length !== uncompressedSize) throw new Error(`archive entry size mismatch: ${rawName}`)
    entries.push({ path: safePath, data: body })
  }
  return entries
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

export function managedRoot(root = larpcodeDataDir()): string {
  return join(root, "deps")
}

export function managedPath(id: EgressDependencyID, version: string, root = larpcodeDataDir()): string {
  return join(managedRoot(root), id, version)
}

function readMarker(dir: string): { id?: string; version?: string; sha256?: string } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as {
      id?: string
      version?: string
      sha256?: string
    }
  } catch {
    return undefined
  }
}

export function installedAsset(id: EgressDependencyID, asset: EgressAsset, root = larpcodeDataDir()): string | undefined {
  const dir = managedPath(id, asset.version, root)
  const binary = join(dir, asset.binary)
  if (!existsSync(binary)) return undefined
  const marker = readMarker(dir)
  if (!marker || marker.id !== id || marker.version !== asset.version || marker.sha256 !== asset.sha256) return undefined
  return binary
}

function manualHint(asset: EgressAsset): string {
  return (
    `Download ${asset.url} (SHA256 ${asset.sha256}), place ${asset.binary} under ` +
    `${managedPath(asset.id, asset.version)}, or set ${dependencyEnv[asset.id]} to an existing binary.`
  )
}

async function download(asset: EgressAsset, options: InstallOptions): Promise<Buffer> {
  const fetcher = options.fetch ?? rawFetch()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 120_000)
  try {
    const response = await fetcher(asset.url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "user-agent": "LarpCode" },
    })
    if (!response.ok) throw new Error(`download failed with HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const actual = sha256(bytes)
    if (actual !== asset.sha256) {
      throw new Error(`SHA256 mismatch (expected ${asset.sha256}, got ${actual})`)
    }
    return bytes
  } finally {
    clearTimeout(timeout)
  }
}

function findEntry(entries: ReadonlyArray<TarEntry>, basename: string): TarEntry | undefined {
  return entries.find((entry) => entry.path.split("/").at(-1) === basename)
}

export async function installDependency(
  id: EgressDependencyID,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const asset = resolveAsset(id, platform, arch)
  if (!asset) return { ok: false, error: missingAssetMessage(id, platform, arch) }
  const root = options.root ?? larpcodeDataDir()

  const existing = installedAsset(id, asset, root)
  if (existing) return { ok: true, path: existing, asset }

  const parent = join(managedRoot(root), id)
  const target = managedPath(id, asset.version, root)
  const staging = join(parent, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`)
  try {
    writeDiag(`[deps] installing ${asset.name} ${asset.version} from ${asset.url}`)
    const bytes = await download(asset, options)
    mkdirSync(staging, { recursive: true })
    const binaryName = asset.binary

    if (asset.archive === "tar.gz" || asset.archive === "zip") {
      const entries = asset.archive === "tar.gz" ? extractTarGz(bytes) : extractZip(bytes)
      const binary = findEntry(entries, binaryName)
      if (!binary) throw new Error(`${binaryName} not found in ${asset.url}`)
      const wantsGeo = id === "tor"
      for (const entry of entries) {
        const base = entry.path.split("/").at(-1) ?? ""
        const keep =
          base === binaryName ||
          (wantsGeo && (base === "geoip" || base === "geoip6")) ||
          ((id === "wireproxy" || id === "usque") && /^(LICENSE|README)/i.test(base)) ||
          (id === "impersonate" && base === "LICENSE")
        if (!keep) continue
        writeFileSync(join(staging, base), entry.data)
        if (base === binaryName) chmodSync(join(staging, base), 0o755)
      }
    } else {
      writeFileSync(join(staging, binaryName), bytes)
      chmodSync(join(staging, binaryName), 0o755)
    }

    if (!existsSync(join(staging, binaryName))) throw new Error(`${binaryName} missing after extraction`)
    writeFileSync(
      join(staging, "manifest.json"),
      JSON.stringify(
        {
          id: asset.id,
          name: asset.name,
          version: asset.version,
          sha256: asset.sha256,
          url: asset.url,
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    )

    mkdirSync(parent, { recursive: true })
    rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
    writeDiag(`[deps] installed ${asset.name} ${asset.version} at ${join(target, binaryName)}`)
    return { ok: true, path: join(target, binaryName), asset }
  } catch (error) {
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {
      /* ignore cleanup failures */
    }
    const message = error instanceof Error ? error.message : String(error)
    const text = `Could not install ${asset.name} ${asset.version}: ${message}. ${manualHint(asset)}`
    writeDiag(`[deps] install failed id=${id}: ${text}`)
    return { ok: false, error: text, asset }
  }
}

export function verifyInstalled(id: EgressDependencyID, root = larpcodeDataDir()): boolean {
  const asset = resolveAsset(id)
  if (!asset) return false
  return installedAsset(id, asset, root) !== undefined
}

export function managedBinaryExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function removeManagedStaging(root = larpcodeDataDir()): void {
  // Best-effort stale staging cleanup for a failed prior install.
  try {
    const base = managedRoot(root)
    if (!existsSync(base)) return
    const { readdirSync } = require("node:fs") as typeof import("node:fs")
    for (const id of readdirSync(base)) {
      const dir = join(base, id)
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(".tmp-")) continue
        rmSync(join(dir, name), { recursive: true, force: true })
      }
    }
  } catch {
    /* ignore */
  }
}

export { dirname as _dirname }
