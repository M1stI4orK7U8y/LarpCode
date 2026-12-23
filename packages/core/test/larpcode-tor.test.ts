import { afterAll, describe, expect, test } from "bun:test"
import { connect as netConnect, createServer, type Server, type Socket } from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  geoipPaths,
  probeTorExit,
  renderTorrc,
  rotateTor,
  signalNewNym,
  socksAddr,
  startTorBridge,
} from "@opencode/core/larpcode-tor"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-tor-test-"))
const servers: Server[] = []

afterAll(async () => {
  for (const server of servers) server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

function listen(server: Server): Promise<number> {
  servers.push(server)
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") reject(new Error("no port"))
      else resolve(address.port)
    })
  })
}

async function closedPort(): Promise<number> {
  const server = createServer()
  const port = await listen(server)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  servers.splice(servers.indexOf(server), 1)
  return port
}

describe("Tor configuration", () => {
  test("renders an ephemeral loopback-only torrc with cookie auth and optional geoip files", () => {
    const torrc = renderTorrc({
      dataDir: "/state/egress/desktop/tor",
      socksPort: 42001,
      controlPort: 42002,
      geoip: "/deps/tor/geoip",
      geoip6: "/deps/tor/geoip6",
    })
    expect(torrc).toBe(
      [
        "SocksPort 127.0.0.1:42001 IsolateSOCKSAuth",
        "ControlPort 127.0.0.1:42002",
        "CookieAuthentication 1",
        `DataDirectory ${path.join("/state/egress/desktop/tor", "tordata")}`,
        "Log notice stdout",
        "ClientOnly 1",
        "AvoidDiskWrites 1",
        "GeoIPFile /deps/tor/geoip",
        "GeoIPv6File /deps/tor/geoip6",
        "",
      ].join("\n"),
    )
    expect(torrc).not.toContain("9150")
    expect(torrc).not.toContain("9151")
    expect(torrc).not.toContain("0.0.0.0")

    const minimal = renderTorrc({ dataDir: "/state/tor", socksPort: 43001, controlPort: 43002 })
    expect(minimal).not.toContain("GeoIPFile")
    expect(minimal).not.toContain("GeoIPv6File")
    expect(minimal).toContain("SocksPort 127.0.0.1:43001")
    expect(minimal).toContain("ControlPort 127.0.0.1:43002")
  })

  test("geoipPaths finds sibling geoip and geoip6 files next to the binary", () => {
    const binDir = path.join(root, "tor-bin")
    fs.mkdirSync(binDir, { recursive: true })
    const bin = path.join(binDir, process.platform === "win32" ? "tor.exe" : "tor")
    fs.writeFileSync(bin, "")
    fs.writeFileSync(path.join(binDir, "geoip"), "geoip")
    fs.writeFileSync(path.join(binDir, "geoip6"), "geoip6")
    expect(geoipPaths(bin)).toEqual({
      geoip: path.join(binDir, "geoip"),
      geoip6: path.join(binDir, "geoip6"),
    })
  })
})

describe("Tor control and probe", () => {
  test("signalNewNym authenticates with the hex cookie, sends NEWNYM, and quits", async () => {
    const cookiePath = path.join(root, "control_auth_cookie")
    fs.writeFileSync(cookiePath, Buffer.from([0x01, 0x02, 0x03, 0xff]))
    const commands: string[] = []
    const server = createServer((socket) => {
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        buffer += chunk
        let index: number
        while ((index = buffer.indexOf("\r\n")) !== -1) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          commands.push(line)
          if (line.startsWith("AUTHENTICATE")) socket.write("250 OK\r\n")
          else if (line === "SIGNAL NEWNYM") socket.write("250 OK\r\n")
          else if (line === "QUIT") socket.end("250 closing connection\r\n")
        }
      })
    })
    const port = await listen(server)
    const result = await signalNewNym(port, cookiePath)
    expect(result.ok).toBe(true)
    expect(result.response).toContain("250 OK")
    expect(commands).toEqual(["AUTHENTICATE 010203ff", "SIGNAL NEWNYM", "QUIT"])
  })

  test("signalNewNym fails honestly when the cookie is missing or the control port is closed", async () => {
    const missing = await signalNewNym(1, path.join(root, "missing-cookie"))
    expect(missing).toEqual({ ok: false, response: "no control auth cookie" })

    const cookiePath = path.join(root, "cookie2")
    fs.writeFileSync(cookiePath, "cookie")
    const port = await closedPort()
    const offline = await signalNewNym(port, cookiePath)
    expect(offline.ok).toBe(false)
    expect(offline.response.length).toBeGreaterThan(0)
  })

  test("probeTorExit rejects a SOCKS listener that refuses the greeting or is offline", async () => {
    const rejecting = createServer((socket) => {
      socket.once("data", () => socket.end(Buffer.from([0x05, 0xff])))
    })
    const rejectingPort = await listen(rejecting)
    expect(await probeTorExit(rejectingPort, 1_000)).toEqual({
      ok: false,
      error: "socks5 greet rejected",
    })

    const port = await closedPort()
    const offline = await probeTorExit(port, 1_000)
    expect(offline.ok).toBe(false)
    if (!offline.ok) expect(offline.error.length).toBeGreaterThan(0)
  })

  test("rotateTor reports a SETCONF failure without sleeping or claiming rotation", async () => {
    const cookiePath = path.join(root, "rotate-missing-cookie")
    const port = await closedPort()
    const outcome = await rotateTor({
      tunnel: { controlPort: port, cookiePath, socksPort: port },
      ipBefore: "203.0.113.55",
      log: () => undefined,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("setconf")
    expect(outcome.ip_before).toBe("203.0.113.55")
    expect(outcome.error).toBe("no control auth cookie")
    expect(outcome.steps[0]).toBe("ip_before=203.0.113.55")
    expect(outcome.steps).toContain("setconf=no control auth cookie")
  })

  test("rotateTor rejects a control reply that does not acknowledge all three SETCONF lines", async () => {
    const cookiePath = path.join(root, "rotate-cookie")
    fs.writeFileSync(cookiePath, Buffer.from([0xab, 0xcd]))
    const commands: string[] = []
    let setconf = 0
    const server = createServer((socket) => {
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        buffer += chunk
        let index: number
        while ((index = buffer.indexOf("\r\n")) !== -1) {
          const line = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          commands.push(line)
          if (line.startsWith("AUTHENTICATE")) socket.write("250 OK\r\n")
          else if (line.startsWith("SETCONF")) {
            setconf += 1
            socket.write(setconf === 1 ? "250 OK\r\n" : "552 Invalid config\r\n")
          } else if (line === "QUIT") socket.end("250 closing connection\r\n")
        }
      })
    })
    const port = await listen(server)
    const outcome = await rotateTor({
      tunnel: { controlPort: port, cookiePath, socksPort: port },
      ipBefore: "203.0.113.55",
      log: () => undefined,
    })
    expect(outcome.status).toBe("failed")
    if (outcome.status !== "failed") throw new Error("expected failed outcome")
    expect(outcome.step).toBe("setconf")
    expect(outcome.error).toBe("Tor refused the new circuit request.")
    expect(commands).toEqual([
      "AUTHENTICATE abcd",
      "SETCONF ExitNodes StrictNodes",
      "SETCONF ExcludeExitNodes",
      "QUIT",
    ])
  })

  test("socksAddr encodes domains, IPv6 literals, and rejects malformed targets", () => {
    const domain = socksAddr("example.test:443")
    expect(domain?.subarray(0, 2)).toEqual(Buffer.from([0x03, 12]))
    expect(domain?.subarray(2, 14).toString("ascii")).toBe("example.test")
    expect(domain?.subarray(14).readUInt16BE(0)).toBe(443)
    const v6 = socksAddr("[2001:db8::1]:8443")
    expect(v6?.subarray(0, 2)).toEqual(Buffer.from([0x04, 0x20]))
    expect(v6?.length).toBe(19)
    expect(v6?.subarray(17).readUInt16BE(0)).toBe(8443)
    expect(socksAddr("missing-port")).toBeUndefined()
    expect(socksAddr("example.test:99999")).toBeUndefined()
    expect(socksAddr(":443")).toBeUndefined()
  })
})

describe("Tor HTTP bridge", () => {
  test("tunnels CONNECT through SOCKS5 and preserves early bytes in both directions", async () => {
    const received: Buffer[] = []
    let seenUser = ""
    const socks = createServer((socket: Socket) => {
      let stage = 0
      let buf = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk])
        while (true) {
          if (stage === 0) {
            if (buf.length < 2) return
            const count = buf[1]!
            if (buf.length < 2 + count) return
            expect(buf[0]).toBe(0x05)
            buf = buf.subarray(2 + count)
            socket.write(Buffer.from([0x05, 0x02]))
            stage = 1
            continue
          }
          if (stage === 1) {
            if (buf.length < 2) return
            const ulen = buf[1]!
            if (buf.length < 2 + ulen + 1) return
            const user = buf.subarray(2, 2 + ulen).toString("utf8")
            const plen = buf[2 + ulen]!
            if (buf.length < 2 + ulen + 1 + plen) return
            seenUser = user
            expect(plen).toBe(1)
            expect(buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8")).toBe("x")
            buf = buf.subarray(3 + ulen + plen)
            socket.write(Buffer.from([0x01, 0x00]))
            stage = 2
            continue
          }
          if (stage === 2) {
            if (buf.length < 5) return
            expect(buf[0]).toBe(0x05)
            expect(buf[1]).toBe(0x01)
            const atyp = buf[3]!
            let len = 0
            if (atyp === 0x03) len = 1 + buf[4]! + 2
            else if (atyp === 0x01) len = 4 + 2
            else if (atyp === 0x04) len = 16 + 2
            if (buf.length < 4 + len) return
            const target = buf.subarray(4, 4 + len)
            expect(target.subarray(1, 1 + target[0]!).toString("ascii")).toBe("example.test")
            buf = buf.subarray(4 + len)
            socket.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]), Buffer.from("SERVER-FIRST")]))
            stage = 3
            continue
          }
          if (stage === 3) {
            if (buf.length === 0) return
            received.push(buf)
            buf = Buffer.alloc(0)
            return
          }
          return
        }
      }
      socket.on("data", onData)
    })
    const socksPort = await listen(socks)
    const bridge = await startTorBridge(`bridge-test-${Date.now()}`, socksPort)
    try {
      const client = netConnect({ host: "127.0.0.1", port: bridge.port })
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve)
        client.once("error", reject)
      })
      let raw = Buffer.alloc(0)
      const response = new Promise<void>((resolve) => {
        client.on("data", (chunk) => {
          raw = Buffer.concat([raw, chunk])
          if (raw.includes(Buffer.from("SERVER-FIRST"))) resolve()
        })
      })
      client.write("CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\nCLIENT-FIRST")
      await Promise.race([response, new Promise((_, reject) => setTimeout(() => reject(new Error("bridge timeout")), 3_000))])
      expect(raw.toString("utf8")).toBe("HTTP/1.1 200 Connection Established\r\n\r\nSERVER-FIRST")
      const deadline = Date.now() + 2_000
      while (received.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
      expect(Buffer.concat(received).toString("utf8")).toBe("CLIENT-FIRST")
      expect(seenUser).toMatch(/^oi\d+$/)
      client.destroy()
    } finally {
      await bridge.close()
    }
  })

  test("refuses non-CONNECT requests with 501 instead of forwarding them", async () => {
    const socksPort = await closedPort()
    const bridge = await startTorBridge(`bridge-501-${Date.now()}`, socksPort)
    try {
      const client = netConnect({ host: "127.0.0.1", port: bridge.port })
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve)
        client.once("error", reject)
      })
      let raw = ""
      const done = new Promise<void>((resolve) => {
        client.on("data", (chunk) => {
          raw += chunk.toString("utf8")
        })
        client.on("end", () => resolve())
        client.on("close", () => resolve())
      })
      client.write("GET / HTTP/1.1\r\nHost: example.test\r\n\r\n")
      await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("bridge timeout")), 2_000))])
      expect(raw).toBe("HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\n\r\n")
      client.destroy()
    } finally {
      await bridge.close()
    }
  })
})
