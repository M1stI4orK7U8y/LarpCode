import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const legacyKey = ["free", "Fallback"].join("")
const envKeys = [
  "XDG_DATA_HOME",
  "LARPCODE_EGRESS",
  "LARPCODE_FORCE_TOR",
  "LARPCODE_WARP_PROTOCOL",
  "LARPCODE_AUTO_ROTATE",
  "LARPCODE_AUTO_ROTATE_MAX_PER_HOUR",
] as const
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<
  (typeof envKeys)[number],
  string | undefined
>
const root = fs.mkdtempSync(path.join(os.tmpdir(), "larpcode-settings-test-"))
process.env.XDG_DATA_HOME = root
for (const key of envKeys.slice(1)) delete process.env[key]

const settings = await import(`../src/larpcode-settings.ts?test=${Date.now()}`)
const settingsPath = path.join(root, "opencode", "larpcode-settings.json")

afterAll(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  fs.rmSync(root, { recursive: true, force: true })
})

beforeEach(() => {
  fs.rmSync(settingsPath, { force: true })
  for (const key of envKeys.slice(1)) delete process.env[key]
})

function writeSettings(value: unknown) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify(value), "utf8")
}

function readSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(settingsPath, "utf8")) as Record<string, unknown>
}

describe("LarpCode settings", () => {
  test("defaults to Direct, auto-rotate on, and a 30/hour cap", () => {
    expect(settings.filePath()).toBe(settingsPath)
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
    })
    expect(settings.sources()).toEqual({
      autoRotate: "default",
      forceTor: "default",
      egress: "default",
      warpProtocol: "default",
    })
  })

  test("ignores a legacy fallback key on read and drops it on the next write", () => {
    writeSettings({ [legacyKey]: true, autoRotate: false, staleKey: "value" })
    const resolved = settings.resolved()
    expect(resolved.autoRotate).toBe(false)
    expect(resolved.egress).toBe("direct")
    expect(resolved.forceTor).toBe(false)
    expect(legacyKey in resolved).toBe(false)

    settings.set({ egress: "warp" })
    const stored = readSettings()
    expect(stored).toEqual({ autoRotate: false, egress: "warp", forceTor: false })
    expect(legacyKey in stored).toBe(false)
    expect("staleKey" in stored).toBe(false)
  })

  test("a legacy fallback-only file still resolves to Direct", () => {
    writeSettings({ [legacyKey]: true })
    expect(settings.resolved().egress).toBe("direct")
    expect(settings.sources().egress).toBe("default")
  })

  test("keeps forceTor as a compatibility alias for tor/warp", () => {
    writeSettings({ forceTor: true })
    expect(settings.resolved()).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.sources()).toMatchObject({ egress: "file", forceTor: "file" })

    writeSettings({ forceTor: false })
    expect(settings.resolved()).toMatchObject({ egress: "warp", forceTor: false })

    expect(settings.set({ forceTor: true })).toMatchObject({ egress: "tor", forceTor: true })
    expect(readSettings()).toEqual({ forceTor: true, egress: "tor" })
    expect(settings.set({ forceTor: false })).toMatchObject({ egress: "warp", forceTor: false })
    expect(readSettings()).toEqual({ forceTor: false, egress: "warp" })
    expect(settings.set({ egress: "tor" })).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.set({ egress: "direct" })).toMatchObject({ egress: "direct", forceTor: false })
  })

  test("environment overrides win and forceTor maps true to Tor and false to WARP", () => {
    writeSettings({ egress: "direct" })
    process.env.LARPCODE_FORCE_TOR = "1"
    expect(settings.resolved()).toMatchObject({ egress: "tor", forceTor: true })
    expect(settings.sources()).toMatchObject({ egress: "env", forceTor: "env" })

    process.env.LARPCODE_FORCE_TOR = "0"
    expect(settings.resolved()).toMatchObject({ egress: "warp", forceTor: false })

    process.env.LARPCODE_EGRESS = "direct"
    expect(settings.resolved()).toMatchObject({ egress: "direct", forceTor: false })

    process.env.LARPCODE_AUTO_ROTATE = "false"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "7.9"
    expect(settings.resolved()).toMatchObject({ autoRotate: false, autoRotateMaxPerHour: 7 })
    expect(settings.sources().autoRotate).toBe("env")
  })

  test("ignores invalid stored and environment values", () => {
    writeSettings({
      egress: "bogus",
      forceTor: "yes",
      warpProtocol: "bogus",
      autoRotate: "yes",
      autoRotateMaxPerHour: 0,
    })
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
    })
    expect(settings.sources()).toEqual({
      autoRotate: "default",
      forceTor: "default",
      egress: "default",
      warpProtocol: "default",
    })

    settings.set({ autoRotate: true })
    expect(readSettings()).toEqual({ autoRotate: true })

    process.env.LARPCODE_EGRESS = "bogus"
    process.env.LARPCODE_FORCE_TOR = "maybe"
    process.env.LARPCODE_WARP_PROTOCOL = "bogus"
    process.env.LARPCODE_AUTO_ROTATE = "sometimes"
    process.env.LARPCODE_AUTO_ROTATE_MAX_PER_HOUR = "not-a-number"
    expect(settings.resolved()).toEqual({
      autoRotate: true,
      autoRotateMaxPerHour: 30,
      forceTor: false,
      egress: "direct",
      warpProtocol: "masque",
      resumeAfterRotation: true,
      egressIdentity: false,
      autoJbCatalogUrl: "https://raw.githubusercontent.com/Tazmyan/LarpCode/main/auto-jb/catalog.json",
      autoJbCatalogTtlHours: 6,
    })
  })

  test("persists and validates warpProtocol with MASQUE as the default", () => {
    expect(settings.resolved().warpProtocol).toBe("masque")
    expect(settings.sources().warpProtocol).toBe("default")
    expect(() => settings.set({ warpProtocol: "quic" as "masque" })).toThrow(
      "warpProtocol must be wireguard or masque",
    )
    expect(settings.set({ warpProtocol: "wireguard" })).toMatchObject({ warpProtocol: "wireguard" })
    expect(readSettings()).toEqual({ warpProtocol: "wireguard" })
    expect(settings.sources().warpProtocol).toBe("file")
    expect(settings.set({ warpProtocol: "masque" })).toMatchObject({ warpProtocol: "masque" })
    expect(readSettings()).toEqual({ warpProtocol: "masque" })

    process.env.LARPCODE_WARP_PROTOCOL = "wireguard"
    expect(settings.resolved().warpProtocol).toBe("wireguard")
    expect(settings.sources().warpProtocol).toBe("env")
  })

  test("rejects invalid writes and persists valid values with the cap floored", () => {
    expect(() => settings.set({ egress: "bogus" as "warp" })).toThrow("egress must be direct, warp, or tor")
    expect(() => settings.set({ autoRotateMaxPerHour: 0 })).toThrow("at least 1")
    expect(() => settings.set({ autoRotateMaxPerHour: Number.NaN })).toThrow("at least 1")
    expect(() => settings.set({ autoRotateMaxPerHour: Number.POSITIVE_INFINITY })).toThrow("at least 1")

    expect(settings.set({ autoRotateMaxPerHour: 2.9 })).toMatchObject({ autoRotateMaxPerHour: 2 })
    expect(readSettings()).toEqual({ autoRotateMaxPerHour: 2 })
  })

  test("malformed JSON falls back to defaults and is replaced on write", () => {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    fs.writeFileSync(settingsPath, "{not json", "utf8")
    expect(settings.resolved().egress).toBe("direct")
    settings.set({ egress: "warp" })
    expect(readSettings()).toEqual({ forceTor: false, egress: "warp" })
  })
})
