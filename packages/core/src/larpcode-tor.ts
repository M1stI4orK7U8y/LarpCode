export * as LarpcodeTor from "./larpcode-tor.js"

// App-owned Tor tunnel. Tor runs under the parent-death supervisor on
// ephemeral loopback SOCKS + control ports with cookie auth, and only
// opencode.ai / *.opencode.ai hosts are routed through it by the shared
// egress router. A loopback HTTP CONNECT bridge translates Bun/Electron HTTP
// proxy requests into Tor SOCKS5 (with per-circuit RFC1929 usernames), while
// curl-impersonate talks to Tor's SOCKS listener directly. It never uses fixed
// 9150/9151 ports or detached children.

import { createServer, createConnection as netConnect, isIPv6, type Server, type Socket } from "node:net"
import { connect as tlsConnect } from "node:tls"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { findTor } from "@opencode/util/larpcode-dependencies"
import { installDependency } from "@opencode/util/larpcode-deps-install"
import { burnedIps } from "@opencode/util/larpcode-egress-history"
import { isPidAlive, larpcodeDataDir, sleep, writeDiag } from "@opencode/util/larpcode-egress-state"
import {
  cleanupStalePid,
  readPidRecord,
  removePidFile,
  spawnSupervisor,
  stopSupervisedPid,
  tailLogLines,
  type SupervisorSpec,
} from "@opencode/util/larpcode-egress-supervisor"
import { TOR_VERSION } from "@opencode/util/larpcode-egress-manifest"

export type TorTunnel = {
  readonly dir: string
  readonly torrcPath: string
  readonly pidFile: string
  readonly logPath: string
  readonly cookiePath: string
  readonly socksPort: number
  readonly controlPort: number
  readonly httpPort: number
  readonly socksUrl: string
  readonly httpUrl: string
  readonly exitIp: string
}

export type TorSetupResult =
  | { ok: true; tunnel: TorTunnel }
  | { ok: false; step: string; error: string; logTail?: string[] }

export type TorSetupOptions = {
  readonly owner?: string
  readonly log?: (line: string) => void
  readonly onInstalling?: (info: { id: string; name: string; version: string } | undefined) => void
  readonly readyTimeoutMs?: number
  readonly skipDependencies?: boolean
}

export type TorRotationOutcome =
  | { status: "rotated"; ip_before: string; ip_after: string; steps: string[] }
  | { status: "same_ip"; ip: string; ip_before: string; ip_after: string; steps: string[] }
  | { status: "unverified"; ip_before: string | null; ip_after: string | null; steps: string[] }
  | { status: "failed"; step: string; error: string; ip_before?: string | null; steps: string[] }

function logLine(options: { log?: (line: string) => void }, line: string): void {
  if (options.log) options.log(line)
  else writeDiag(line)
}

export function torStateDir(owner = "default"): string {
  return join(larpcodeDataDir(), "egress", owner, "tor")
}

function pickFreePort(): Promise<number> {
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

export function geoipPaths(bin: string): { geoip?: string; geoip6?: string } {
  const candidates = [
    join(dirname(bin), "geoip"),
    join(dirname(bin), "..", "share", "tor", "geoip"),
    "/usr/share/tor/geoip",
  ]
  const geoip = candidates.find((candidate) => existsSync(candidate))
  if (!geoip) return {}
  return { geoip, geoip6: existsSync(`${geoip}6`) ? `${geoip}6` : undefined }
}

export function renderTorrc(options: {
  dataDir: string
  socksPort: number
  controlPort: number
  geoip?: string
  geoip6?: string
}): string {
  const lines = [
    `SocksPort 127.0.0.1:${options.socksPort} IsolateSOCKSAuth`,
    `ControlPort 127.0.0.1:${options.controlPort}`,
    "CookieAuthentication 1",
    `DataDirectory ${join(options.dataDir, "tordata")}`,
    "Log notice stdout",
    "ClientOnly 1",
    "AvoidDiskWrites 1",
  ]
  if (options.geoip) lines.push(`GeoIPFile ${options.geoip}`)
  if (options.geoip6) lines.push(`GeoIPv6File ${options.geoip6}`)
  return lines.join("\n") + "\n"
}

// Tor gives every distinct SOCKS username its own circuit (IsolateSOCKSAuth),
// so rotating the username rotates the exit without waiting on NEWNYM's 10s
// rate limit.
let torCircuit = 0

export function torCircuitUser(): string {
  return `oi${torCircuit}`
}

export function nextTorCircuit(): string {
  torCircuit += 1
  return torCircuitUser()
}

/** The addresses Tor must not exit from: the burned IPv4 addresses. */
export function torExcludedExits(now = Date.now()): string {
  return burnedIps(now)
    .map((entry) => entry.ip)
    .filter((ip) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split(".").every((part) => Number(part) <= 255))
    .join(",")
}

const MAX_HEAD_BYTES = 64 * 1024
const TOR_SOCKS_HOLD_MS = 60_000
const TOR_SOCKS_CONNECT_TIMEOUT_MS = 5_000

function ipv4ToBytes(host: string): Buffer | undefined {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return undefined
  const parts = host.split(".").map(Number)
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return Buffer.from(parts)
}

function ipv6ToBytes(input: string): Buffer | undefined {
  if (!isIPv6(input)) return undefined
  let text = input.toLowerCase()
  const lastColon = text.lastIndexOf(":")
  const tail = text.slice(lastColon + 1)
  if (tail.includes(".")) {
    const v4 = ipv4ToBytes(tail)
    if (!v4) return undefined
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16)
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16)
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`
  }
  const halves = text.split("::")
  if (halves.length > 2) return undefined
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - left.length - right.length
  if (halves.length === 1 && missing !== 0) return undefined
  if (halves.length === 2 && missing < 1) return undefined
  const groups = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right]
  if (groups.length !== 8) return undefined
  const out = Buffer.alloc(16)
  for (let index = 0; index < 8; index++) {
    const value = Number.parseInt(groups[index]!, 16)
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return undefined
    out.writeUInt16BE(value, index * 2)
  }
  return out
}

/**
 * The SOCKS5 address (type, address, port) of a CONNECT target `host:port`.
 * An IPv6 literal (`[::1]:443`) goes as an address without its brackets;
 * anything else goes as a name so Tor resolves it remotely.
 */
export function socksAddr(addr: string): Buffer | undefined {
  const colon = addr.lastIndexOf(":")
  if (colon <= 0) return undefined
  const hostPart = addr.slice(0, colon)
  const portText = addr.slice(colon + 1)
  if (!/^\d+$/.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return undefined
  const host = hostPart.startsWith("[") && hostPart.endsWith("]") ? hostPart.slice(1, -1) : hostPart
  if (!host) return undefined
  let out: Buffer
  if (host.includes(":")) {
    const bytes = ipv6ToBytes(host)
    if (!bytes) return undefined
    out = Buffer.concat([Buffer.from([0x04]), bytes])
  } else {
    const domain = Buffer.from(host, "utf8")
    if (domain.length > 255) return undefined
    out = Buffer.concat([Buffer.from([0x03, domain.length]), domain])
  }
  const portBytes = Buffer.alloc(2)
  portBytes.writeUInt16BE(port, 0)
  return Buffer.concat([out, portBytes])
}

function domainTarget(host: string, port: number): Buffer {
  const domain = Buffer.from(host, "ascii")
  if (domain.length > 255) throw new Error("socks5 domain too long")
  const out = Buffer.concat([Buffer.from([0x03, domain.length]), domain, Buffer.alloc(2)])
  out.writeUInt16BE(port, out.length - 2)
  return out
}

class SocketReader {
  private buffer: Buffer = Buffer.alloc(0)
  private ended = false
  private failure: Error | undefined
  private waiter:
    | { need: number; resolve: (value: Buffer) => void; reject: (error: Error) => void }
    | undefined
  private readonly onData = (chunk: Buffer) => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.pump()
  }
  private readonly onEnd = () => {
    this.ended = true
    this.pump()
  }
  private readonly onError = (error: Error) => {
    this.failure = error
    this.pump()
  }
  private readonly onTimeout = () => {
    this.failure = new Error("socks5 timeout")
    this.pump()
  }

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData)
    socket.once("end", this.onEnd)
    socket.once("close", this.onEnd)
    socket.once("error", this.onError)
    socket.once("timeout", this.onTimeout)
  }

  readExact(need: number): Promise<Buffer> {
    if (this.buffer.length >= need) {
      const value = this.buffer.subarray(0, need)
      this.buffer = this.buffer.subarray(need)
      return Promise.resolve(value)
    }
    if (this.failure) return Promise.reject(this.failure)
    if (this.ended) return Promise.reject(new Error("socks5 connection closed"))
    if (this.waiter) return Promise.reject(new Error("socks5 concurrent read"))
    return new Promise((resolve, reject) => {
      this.waiter = { need, resolve, reject }
      this.pump()
    })
  }

  private pump(): void {
    if (!this.waiter) return
    if (this.buffer.length >= this.waiter.need) {
      const { need, resolve } = this.waiter
      this.waiter = undefined
      const value = this.buffer.subarray(0, need)
      this.buffer = this.buffer.subarray(need)
      resolve(value)
      return
    }
    if (this.failure) {
      const { reject } = this.waiter
      this.waiter = undefined
      reject(this.failure)
      return
    }
    if (this.ended) {
      const { reject } = this.waiter
      this.waiter = undefined
      reject(new Error("socks5 connection closed"))
    }
  }

  /** Detach from the socket and return any bytes already read past the handshake. */
  release(): { rest: Buffer } {
    this.socket.pause()
    this.socket.removeListener("data", this.onData)
    this.socket.removeListener("end", this.onEnd)
    this.socket.removeListener("close", this.onEnd)
    this.socket.removeListener("error", this.onError)
    this.socket.removeListener("timeout", this.onTimeout)
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    return { rest }
  }

  dispose(): void {
    this.socket.removeListener("data", this.onData)
    this.socket.removeListener("end", this.onEnd)
    this.socket.removeListener("close", this.onEnd)
    this.socket.removeListener("error", this.onError)
    this.socket.removeListener("timeout", this.onTimeout)
    this.waiter = undefined
  }
}

function connectOnce(port: number, timeoutMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port })
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener("connect", onConnect)
      socket.removeListener("error", onError)
      if (error) {
        socket.destroy()
        reject(error)
      } else {
        resolve(socket)
      }
    }
    const onConnect = () => finish()
    const onError = (error: Error) => finish(error)
    const timer = setTimeout(() => finish(new Error("socks5 connect timeout")), timeoutMs)
    socket.once("connect", onConnect)
    socket.once("error", onError)
  })
}

class SocksAuthError extends Error {}

async function connectSocks5Once(
  options: {
    socksPort: number
    target: Buffer
    username?: string
    password?: string
  },
  timeoutMs: number,
): Promise<{ socket: Socket; rest: Buffer }> {
  const socket = await connectOnce(
    options.socksPort,
    Math.max(250, Math.min(timeoutMs, TOR_SOCKS_CONNECT_TIMEOUT_MS)),
  )
  socket.setTimeout(timeoutMs)
  const reader = new SocketReader(socket)
  try {
    const username = options.username
    const password = options.password ?? ""
    const greeting = username === undefined ? Buffer.from([0x05, 0x01, 0x00]) : Buffer.from([0x05, 0x02, 0x00, 0x02])
    socket.write(greeting)
    const method = await reader.readExact(2)
    if (method[0] !== 0x05) throw new SocksAuthError("socks5 greet rejected")
    if (method[1] === 0x02) {
      if (username === undefined) throw new SocksAuthError("socks5 auth required")
      const user = Buffer.from(username, "utf8")
      const pass = Buffer.from(password, "utf8")
      if (user.length > 255 || pass.length > 255) throw new SocksAuthError("socks5 credentials too long")
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, user.length]),
          user,
          Buffer.from([pass.length]),
          pass,
        ]),
      )
      const auth = await reader.readExact(2)
      if (auth[1] !== 0x00) throw new SocksAuthError("socks5 auth rejected")
    } else if (method[1] !== 0x00) {
      throw new SocksAuthError("socks5 greet rejected")
    }
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), options.target]))
    const header = await reader.readExact(4)
    if (header[0] !== 0x05 || header[1] !== 0x00) {
      throw new Error(`socks5 connect rep=${header[1]}`)
    }
    const atyp = header[3]
    if (atyp === 0x01) {
      await reader.readExact(6)
    } else if (atyp === 0x04) {
      await reader.readExact(18)
    } else if (atyp === 0x03) {
      const length = await reader.readExact(1)
      await reader.readExact(length[0]! + 2)
    } else {
      throw new Error(`socks5 unknown atyp ${atyp}`)
    }
    socket.setTimeout(0)
    const { rest } = reader.release()
    return { socket, rest }
  } catch (error) {
    reader.dispose()
    socket.destroy()
    throw error
  }
}

async function connectSocks5Tunnel(options: {
  socksPort: number
  target: Buffer
  username?: string
  password?: string
  timeoutMs?: number
  holdMs?: number
}): Promise<{ socket: Socket; rest: Buffer }> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const holdMs = options.holdMs ?? 0
  const deadline = Date.now() + Math.max(0, holdMs)
  let lastError: Error = new Error("socks5 connect failed")
  while (true) {
    const remaining = holdMs > 0 ? Math.max(250, Math.min(timeoutMs, deadline - Date.now())) : timeoutMs
    try {
      return await connectSocks5Once(options, remaining)
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
      if (lastError instanceof SocksAuthError || Date.now() >= deadline) throw lastError
      await sleep(250)
    }
  }
}

/** GET /api/ip through the Tor SOCKS listener and require IsTor: true. */
export function probeTorExit(
  socksPort: number,
  timeoutMs = 20_000,
  options: { username?: string; password?: string } = {},
): Promise<{ ok: true; ip: string } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: { ok: true; ip: string } | { ok: false; error: string }) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    void (async () => {
      let socket: Socket
      try {
        const result = await connectSocks5Tunnel({
          socksPort,
          target: domainTarget("check.torproject.org", 443),
          username: options.username ?? torCircuitUser(),
          password: options.password ?? "x",
          timeoutMs: Math.min(timeoutMs, 15_000),
        })
        socket = result.socket
        if (result.rest.length > 0) socket.unshift(result.rest)
        // release() pauses the socket so handshake bytes cannot be lost before
        // the TLS wrapper attaches; resume so the server response can be read.
        socket.resume()
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
        return
      }
      const tls = tlsConnect({ socket, servername: "check.torproject.org", ALPNProtocols: ["http/1.1"] })
      const timer = setTimeout(() => {
        tls.destroy()
        finish({ ok: false, error: "Tor exit probe timed out" })
      }, timeoutMs)
      let raw = ""
      tls.once("secureConnect", () => {
        tls.write(
          "GET /api/ip HTTP/1.1\r\n" +
            "Host: check.torproject.org\r\n" +
            "User-Agent: LarpCode-tor-probe\r\n" +
            "Accept: application/json\r\n" +
            "Connection: close\r\n\r\n",
        )
      })
      tls.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8")
      })
      tls.on("end", () => {
        clearTimeout(timer)
        const split = raw.indexOf("\r\n\r\n")
        if (split === -1) {
          finish({ ok: false, error: "Tor exit probe returned no HTTP body" })
          return
        }
        const body = raw.slice(split + 4).trim()
        try {
          const parsed = JSON.parse(body) as { IsTor?: boolean; IP?: string }
          if (parsed.IsTor !== true || !parsed.IP) {
            finish({ ok: false, error: `Tor probe did not verify IsTor: ${body.slice(0, 160)}` })
            return
          }
          finish({ ok: true, ip: parsed.IP })
        } catch {
          finish({ ok: false, error: `Tor exit probe returned invalid JSON: ${body.slice(0, 160)}` })
        }
      })
      tls.on("error", (error: Error) => {
        clearTimeout(timer)
        finish({ ok: false, error: error.message })
      })
    })()
  })
}

// --- Local HTTP CONNECT -> Tor SOCKS5 bridge -------------------------------

export type TorBridge = {
  readonly owner: string
  readonly socksPort: number
  readonly port: number
  readonly url: string
  readonly server: Server
  readonly streams: Set<Socket>
  close(): Promise<void>
  dropTunnels(): void
}

const bridges = new Map<string, TorBridge>()

async function closeBridge(owner: string): Promise<void> {
  const bridge = bridges.get(owner)
  if (!bridge) return
  bridges.delete(owner)
  await bridge.close()
}

function readHttpHead(socket: Socket): Promise<{ head: string; rest: Buffer } | undefined> {
  return new Promise((resolve) => {
    let buffer: Buffer = Buffer.alloc(0)
    let settled = false
    const finish = (value: { head: string; rest: Buffer } | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener("data", onData)
      socket.removeListener("end", onEnd)
      socket.removeListener("error", onEnd)
      socket.removeListener("close", onEnd)
      if (value) socket.pause()
      resolve(value)
    }
    const onData = (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      const crlf = buffer.indexOf("\r\n\r\n")
      const lf = crlf === -1 ? buffer.indexOf("\n\n") : -1
      if (crlf !== -1) {
        finish({ head: buffer.subarray(0, crlf).toString("latin1"), rest: buffer.subarray(crlf + 4) })
        return
      }
      if (lf !== -1) {
        finish({ head: buffer.subarray(0, lf).toString("latin1"), rest: buffer.subarray(lf + 2) })
        return
      }
      if (buffer.length > MAX_HEAD_BYTES) {
        socket.destroy()
        finish(undefined)
      }
    }
    const onEnd = () => finish(undefined)
    const timer = setTimeout(() => {
      socket.destroy()
      finish(undefined)
    }, 10_000)
    socket.on("data", onData)
    socket.once("end", onEnd)
    socket.once("error", onEnd)
    socket.once("close", onEnd)
  })
}

async function handleBridgeClient(client: Socket, bridge: TorBridge): Promise<void> {
  const request = await readHttpHead(client)
  if (!request) {
    client.destroy()
    return
  }
  const firstLine = request.head.split(/\r?\n/, 1)[0] ?? ""
  const parts = firstLine.trim().split(/\s+/)
  if (parts[0] !== "CONNECT") {
    client.end("HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\n\r\n")
    return
  }
  const target = parts[1] ? socksAddr(parts[1]) : undefined
  if (!target) {
    client.destroy()
    return
  }

  let upstream: Socket
  // Bytes the client already sent after its CONNECT head go to the target;
  // bytes Tor already buffered after its SOCKS reply go back to the client.
  const clientRest = request.rest
  let upstreamRest: Buffer = Buffer.alloc(0)
  try {
    const connected = await connectSocks5Tunnel({
      socksPort: bridge.socksPort,
      target,
      username: torCircuitUser(),
      password: "x",
      timeoutMs: 15_000,
      holdMs: TOR_SOCKS_HOLD_MS,
    })
    upstream = connected.socket
    upstreamRest = connected.rest
  } catch {
    client.destroy()
    return
  }

  bridge.streams.add(client)
  bridge.streams.add(upstream)
  const cleanup = () => {
    bridge.streams.delete(client)
    bridge.streams.delete(upstream)
  }
  const abort = () => {
    client.destroy()
    upstream.destroy()
    cleanup()
  }
  client.once("error", abort)
  upstream.once("error", abort)
  client.once("close", () => {
    upstream.destroy()
    cleanup()
  })
  upstream.once("close", () => {
    client.destroy()
    cleanup()
  })

  try {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
  } catch {
    abort()
    return
  }
  if (upstreamRest.length > 0) client.write(upstreamRest)
  if (clientRest.length > 0) upstream.write(clientRest)
  client.pipe(upstream)
  upstream.pipe(client)
}

export async function startTorBridge(owner: string, socksPort: number): Promise<TorBridge> {
  await closeBridge(owner)
  const streams = new Set<Socket>()
  const server = createServer((client) => {
    void handleBridgeClient(client, bridge)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === "string") {
    server.close()
    throw new Error("Could not bind the Tor HTTP bridge")
  }
  const port = address.port
  const bridge: TorBridge = {
    owner,
    socksPort,
    port,
    url: `http://127.0.0.1:${port}`,
    server,
    streams,
    dropTunnels() {
      for (const stream of [...streams]) {
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
      }
      streams.clear()
    },
    close() {
      bridge.dropTunnels()
      if (bridges.get(owner) === bridge) bridges.delete(owner)
      return new Promise((resolve) => {
        server.close(() => resolve())
      })
    },
  }
  server.on("error", () => {
    bridge.dropTunnels()
  })
  server.unref?.()
  bridges.set(owner, bridge)
  return bridge
}

/** Drop every live HTTP bridge tunnel (used after rotating the Tor circuit). */
export function dropTorTunnels(httpPort?: number): void {
  for (const bridge of bridges.values()) {
    if (httpPort === undefined || bridge.port === httpPort) bridge.dropTunnels()
  }
}

async function waitForPort(port: number, deadline: number): Promise<boolean> {
  while (Date.now() < deadline) {
    try {
      const socket = await connectOnce(port, 1_000)
      socket.destroy()
      return true
    } catch {
      await sleep(150)
    }
  }
  return false
}

export async function setupTor(options: TorSetupOptions = {}): Promise<TorSetupResult> {
  const log = (line: string) => logLine(options, line)
  const owner = options.owner ?? "default"
  const dir = torStateDir(options.owner)
  mkdirSync(dir, { recursive: true })
  const pidFile = join(dir, "tor.pid")
  const logPath = join(dir, "tor.log")
  cleanupStalePid(pidFile, dir)
  await stopSupervisedPid(pidFile)
  await closeBridge(owner)

  let binary = findTor()
  if (!binary) {
    if (options.skipDependencies) {
      return { ok: false, step: "dependency", error: "Tor binary was not found (bundled, managed, or PATH)" }
    }
    options.onInstalling?.({ id: "tor", name: "Tor Expert Bundle", version: TOR_VERSION })
    try {
      const installed = await installDependency("tor")
      if (!installed.ok) return { ok: false, step: "install-tor", error: installed.error }
      binary = installed.path
    } finally {
      options.onInstalling?.(undefined)
    }
  }

  let socksPort = 0
  let controlPort = 0
  for (let attempt = 0; attempt < 3; attempt++) {
    socksPort = await pickFreePort()
    controlPort = await pickFreePort()
    while (controlPort === socksPort) controlPort = await pickFreePort()
    break
  }
  if (!socksPort || !controlPort) return { ok: false, step: "ports", error: "Could not allocate Tor loopback ports" }

  const geo = geoipPaths(binary!)
  const torrcPath = join(dir, "torrc")
  const tordata = join(dir, "tordata")
  mkdirSync(tordata, { recursive: true })
  writeFileSync(
    torrcPath,
    renderTorrc({ dataDir: dir, socksPort, controlPort, ...geo }),
    { encoding: "utf8", mode: 0o600 },
  )
  const spec: SupervisorSpec = {
    kind: "tor",
    binary: binary!,
    args: ["-f", torrcPath],
    configPath: torrcPath,
    parentPid: process.pid,
    pidFile,
    logPath,
    env:
      process.platform === "linux"
        ? {
            LD_LIBRARY_PATH: [dirname(binary!), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":"),
          }
        : undefined,
  }
  rmSync(pidFile, { force: true })
  // Truncate the previous run's log so a stale "Bootstrapped 100%" line can
  // never make this setup look ready before the new daemon opens its ports.
  writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600 })
  log("[tor] starting")
  spawnSupervisor(spec)

  const deadline = Date.now() + (options.readyTimeoutMs ?? 90_000)
  let booted = false
  let seenChild = false
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(logPath, "utf8")
      if (content.includes("Bootstrapped 100%")) {
        booted = true
        break
      }
      if (/Failed to parse\/validate config/i.test(content)) {
        await stopSupervisedPid(pidFile)
        return { ok: false, step: "config", error: "Tor config parse failed" }
      }
    } catch {
      /* log not created yet */
    }
    const record = readPidRecord(pidFile)
    if (record && record.childPid > 0) {
      seenChild = true
      if (!isPidAlive(record.childPid)) {
        const tail = tailLogLines(logPath, 5)
        await stopSupervisedPid(pidFile)
        return {
          ok: false,
          step: "start",
          error: `Tor exited before bootstrap${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
          logTail: tail,
        }
      }
    } else if (seenChild) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      return {
        ok: false,
        step: "start",
        error: `Tor exited before bootstrap${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
        logTail: tail,
      }
    }
    await sleep(400)
  }
  if (!booted) {
    const tail = tailLogLines(logPath, 5)
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    return {
      ok: false,
      step: "bootstrap",
      error: `Tor bootstrap timed out after ${Math.round((options.readyTimeoutMs ?? 90_000) / 1000)}s${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
      logTail: tail,
    }
  }

  // Wait for the SOCKS listener and retry the exit proof until the deadline.
  // A single transient refusal right after bootstrap must not fail setup, but
  // a dead daemon must stop immediately instead of masquerading as ready.
  if (!(await waitForPort(socksPort, Math.min(deadline, Date.now() + 10_000)))) {
    const tail = tailLogLines(logPath, 5)
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    return { ok: false, step: "proof", error: "Tor proof failed: socks5 connect timeout", logTail: tail }
  }
  let proof: { ok: true; ip: string } | { ok: false; error: string } = {
    ok: false,
    error: "Tor proof timed out",
  }
  let proofAttempts = 0
  while (Date.now() < deadline) {
    const record = readPidRecord(pidFile)
    if (!record || record.childPid <= 0 || !isPidAlive(record.childPid)) {
      const tail = tailLogLines(logPath, 5)
      await stopSupervisedPid(pidFile)
      removePidFile(pidFile)
      return {
        ok: false,
        step: "start",
        error: `Tor exited during proof${tail.length ? `: ${tail[tail.length - 1]}` : ""}`,
        logTail: tail,
      }
    }
    proofAttempts += 1
    const remaining = Math.max(500, Math.min(15_000, deadline - Date.now()))
    proof = await probeTorExit(socksPort, remaining)
    if (proof.ok) break
    log(`[tor] proof attempt=${proofAttempts} failed: ${proof.error}`)
    if (Date.now() >= deadline) break
    await sleep(400)
  }
  if (!proof.ok) {
    const tail = tailLogLines(logPath, 5)
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    return { ok: false, step: "proof", error: `Tor proof failed: ${proof.error}`, logTail: tail }
  }

  let bridge: TorBridge
  try {
    bridge = await startTorBridge(owner, socksPort)
  } catch (error) {
    const tail = tailLogLines(logPath, 5)
    await stopSupervisedPid(pidFile)
    removePidFile(pidFile)
    return {
      ok: false,
      step: "bridge",
      error: `Tor HTTP bridge failed: ${error instanceof Error ? error.message : String(error)}`,
      logTail: tail,
    }
  }
  log(`[tor] ready ip=${proof.ip} bridge=${bridge.url}`)
  return {
    ok: true,
    tunnel: {
      dir,
      torrcPath,
      pidFile,
      logPath,
      cookiePath: join(tordata, "control_auth_cookie"),
      socksPort,
      controlPort,
      httpPort: bridge.port,
      socksUrl: `socks5://127.0.0.1:${socksPort}`,
      httpUrl: bridge.url,
      exitIp: proof.ip,
    },
  }
}

function sendControl(port: number, commands: string[], timeoutMs = 8_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = netConnect({ host: "127.0.0.1", port })
    let out = ""
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(out)
    }
    const timer = setTimeout(() => {
      sock.destroy()
      finish(new Error("tor control timeout"))
    }, timeoutMs)
    sock.setEncoding("utf8")
    sock.once("connect", () => {
      for (const command of commands) sock.write(`${command}\r\n`)
    })
    sock.on("data", (chunk: string) => {
      out += chunk
      if (/250 closing connection/i.test(out)) {
        sock.destroy()
        finish()
      }
    })
    sock.on("close", () => finish())
    sock.on("error", (error) => {
      sock.destroy()
      finish(error)
    })
  })
}

export async function signalNewNym(
  controlPort: number,
  cookiePath: string,
): Promise<{ ok: boolean; response: string }> {
  let cookie: string
  try {
    cookie = readFileSync(cookiePath).toString("hex")
  } catch {
    return { ok: false, response: "no control auth cookie" }
  }
  try {
    const response = await sendControl(controlPort, [`AUTHENTICATE ${cookie}`, "SIGNAL NEWNYM", "QUIT"])
    return { ok: /250 OK/.test(response), response: response.trim() }
  } catch (error) {
    return { ok: false, response: error instanceof Error ? error.message : String(error) }
  }
}

export async function stopTor(owner = "default"): Promise<void> {
  const dir = torStateDir(owner)
  const pidFile = join(dir, "tor.pid")
  await closeBridge(owner)
  await stopSupervisedPid(pidFile)
  removePidFile(pidFile)
  try {
    rmSync(join(dir, "tordata", "control_auth_cookie"), { force: true })
  } catch {
    /* ignore */
  }
  writeDiag(`[tor] stopped owner=${owner}`)
}

export async function rotateTor(options: {
  owner?: string
  tunnel: Pick<TorTunnel, "controlPort" | "cookiePath" | "socksPort"> &
    Partial<Pick<TorTunnel, "httpPort" | "httpUrl">>
  ipBefore: string | null
  log?: (line: string) => void
}): Promise<TorRotationOutcome> {
  const steps: string[] = []
  const step = (line: string) => {
    steps.push(line)
    if (options.log) options.log(line)
    else writeDiag(line)
  }
  step(`ip_before=${options.ipBefore ?? "unknown"}`)

  let cookie: string
  try {
    cookie = readFileSync(options.tunnel.cookiePath).toString("hex")
  } catch {
    step("setconf=no control auth cookie")
    return {
      status: "failed",
      step: "setconf",
      error: "no control auth cookie",
      ip_before: options.ipBefore,
      steps,
    }
  }

  const excluded = torExcludedExits()
  const commands = [
    `AUTHENTICATE ${cookie}`,
    "SETCONF ExitNodes StrictNodes",
    excluded ? `SETCONF ExcludeExitNodes=${excluded}` : "SETCONF ExcludeExitNodes",
    "QUIT",
  ]
  let response: string
  try {
    response = await sendControl(options.tunnel.controlPort, commands)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    step(`setconf=${message}`)
    return { status: "failed", step: "setconf", error: message, ip_before: options.ipBefore, steps }
  }
  const okLines = response.split(/\r?\n/).filter((line) => line.startsWith("250 OK")).length
  if (okLines < 3) {
    const detail = response.trim() || "empty response"
    step(`setconf=${detail}`)
    return {
      status: "failed",
      step: "setconf",
      error: "Tor refused the new circuit request.",
      ip_before: options.ipBefore,
      steps,
    }
  }
  step(`setconf=ok excluded=${excluded || "none"}`)

  const circuit = nextTorCircuit()
  step(`circuit=${circuit}`)
  if (options.tunnel.httpPort !== undefined) dropTorTunnels(options.tunnel.httpPort)
  else dropTorTunnels()
  if (options.owner) dropTorTunnelsForOwner(options.owner)

  let latest: string | undefined
  let lastError = "Tor did not answer after the new circuit."
  for (let attempt = 0; attempt < 40; attempt++) {
    const proof = await probeTorExit(options.tunnel.socksPort, 8_000)
    if (proof.ok) {
      latest = proof.ip
      if (!options.ipBefore || proof.ip !== options.ipBefore) break
    } else {
      lastError = proof.error
    }
    await sleep(400)
  }
  if (!latest) {
    step(`probe failed: ${lastError}`)
    return { status: "failed", step: "probe-after", error: lastError, ip_before: options.ipBefore, steps }
  }
  step(`ip_after=${latest}`)
  if (!options.ipBefore) {
    return { status: "unverified", ip_before: null, ip_after: latest, steps }
  }
  if (options.ipBefore === latest) {
    return { status: "same_ip", ip: latest, ip_before: options.ipBefore, ip_after: latest, steps }
  }
  return { status: "rotated", ip_before: options.ipBefore, ip_after: latest, steps }
}

function dropTorTunnelsForOwner(owner: string): void {
  const bridge = bridges.get(owner)
  bridge?.dropTunnels()
}
