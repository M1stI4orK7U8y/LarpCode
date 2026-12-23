import { beforeEach, describe, expect, mock, test } from "bun:test"
import path from "node:path"
import type { DesktopPaths } from "../paths"
import { BACKGROUND_COLOR_KEY } from "../storage/keys"

const stored = new Map<string, unknown>()
const writes: Array<[string, unknown]> = []
const theme = { dark: true }
const windows: Array<{ calls: string[]; setBackgroundColor(color: string): void; invalidateShadow(): void }> = []

mock.module("../storage/store", () => ({
  getStore: () => ({
    get: (key: string) => stored.get(key),
    set: (key: string, value: unknown) => {
      writes.push([key, value])
      stored.set(key, value)
    },
  }),
}))

mock.module("electron", () => ({
  app: {
    isPackaged: false,
    getAppPath: () => "/app",
    getPath: () => "/tmp/larpcode-test",
    dock: undefined,
  },
  BrowserWindow: {
    getAllWindows: () => windows,
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
  },
  nativeTheme: {
    get shouldUseDarkColors() {
      return theme.dark
    },
    themeSource: "system",
  },
}))

const { savedBackgroundColor, storedBackgroundColor } = await import("./defaults")
const { getBackgroundColor, setBackgroundColor, windowAppearance } = await import("./appearance")

const paths = {
  developmentResourcesRoot: "/resources",
  preloadPath: "/resources/preload.js",
} as DesktopPaths.Resolved

beforeEach(() => {
  stored.clear()
  writes.length = 0
  windows.length = 0
  theme.dark = true
})

describe("desktop window background", () => {
  test("boots opaque with the default dark or light kit base", () => {
    expect(storedBackgroundColor()).toBe("#101214")
    theme.dark = false
    expect(storedBackgroundColor()).toBe("#f8f7f3")
  })

  test("uses the renderer's last opaque report and ignores legacy transparent values", () => {
    stored.set(BACKGROUND_COLOR_KEY, "#0d151c")
    expect(savedBackgroundColor()).toBe("#0d151c")
    expect(storedBackgroundColor()).toBe("#0d151c")

    for (const legacy of ["#00000000", "transparent", 42, null]) {
      stored.set(BACKGROUND_COLOR_KEY, legacy)
      expect(savedBackgroundColor()).toBeUndefined()
      expect(storedBackgroundColor()).toBe("#101214")
    }
  })

  test("window options stay opaque and follow the stored base", () => {
    theme.dark = false
    const options = windowAppearance(path, paths)
    expect(options.transparent).toBe(false)
    expect(options.backgroundColor).toBe("#f8f7f3")

    stored.set(BACKGROUND_COLOR_KEY, "#fbf8f3")
    const custom = windowAppearance(path, paths)
    expect(custom.transparent).toBe(false)
    expect(custom.backgroundColor).toBe("#fbf8f3")
  })

  test("applies the renderer's base to every window, persists changes once, and never passes transparency", () => {
    const first = { calls: [] as string[], setBackgroundColor: (color: string) => first.calls.push(color), invalidateShadow() {} }
    const second = { calls: [] as string[], setBackgroundColor: (color: string) => second.calls.push(color), invalidateShadow() {} }
    windows.push(first, second)

    setBackgroundColor("#222222")
    expect(first.calls).toEqual(["#222222"])
    expect(second.calls).toEqual(["#222222"])
    expect(stored.get(BACKGROUND_COLOR_KEY)).toBe("#222222")
    expect(writes).toEqual([[BACKGROUND_COLOR_KEY, "#222222"]])
    expect(getBackgroundColor()).toBe("#222222")

    // The renderer reports its background on every boot; an unchanged report must not rewrite the settings file.
    setBackgroundColor("#222222")
    expect(writes).toHaveLength(1)

    // A stale transparent report from the removed Clear kit falls back to the stored opaque base.
    setBackgroundColor("#00000000")
    expect(first.calls.at(-1)).toBe("#222222")
    expect(second.calls.at(-1)).toBe("#222222")
    expect(stored.get(BACKGROUND_COLOR_KEY)).toBe("#222222")
    expect(writes).toHaveLength(1)

    setBackgroundColor("transparent")
    expect(first.calls.at(-1)).toBe("#222222")
    expect(second.calls.at(-1)).toBe("#222222")
    expect(stored.get(BACKGROUND_COLOR_KEY)).toBe("#222222")
    expect(writes).toHaveLength(1)

    setBackgroundColor("#abcdef")
    expect(first.calls.at(-1)).toBe("#abcdef")
    expect(second.calls.at(-1)).toBe("#abcdef")
    expect(stored.get(BACKGROUND_COLOR_KEY)).toBe("#abcdef")
    expect(writes).toEqual([
      [BACKGROUND_COLOR_KEY, "#222222"],
      [BACKGROUND_COLOR_KEY, "#abcdef"],
    ])
    expect(getBackgroundColor()).toBe("#abcdef")
  })
})
