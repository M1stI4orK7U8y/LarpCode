import { beforeEach, describe, expect, test } from "bun:test"

const src = await Bun.file(new URL("../public/lc-theme-preload.js", import.meta.url)).text()

const run = () => Function(src)()

beforeEach(() => {
  document.head.innerHTML = ""
  document.documentElement.removeAttribute("data-theme")
  document.documentElement.removeAttribute("data-color-scheme")
  document.documentElement.removeAttribute("data-larp-theme")
  document.documentElement.removeAttribute("data-larp-appearance")
  document.documentElement.style.removeProperty("background-color")
  localStorage.clear()
})

describe("theme preload", () => {
  test.each([
    { stored: undefined, theme: "graphite", family: "dark", background: "#101214" },
    { stored: "larpcode-slate", theme: "slate", family: "dark", background: "#0d151c" },
    { stored: "espresso", theme: "espresso", family: "dark", background: "#19120d" },
    { stored: "paper", theme: "paper", family: "light", background: "#f8f7f3" },
    { stored: "porcelain", theme: "porcelain", family: "light", background: "#fbf8f3" },
    { stored: "mist", theme: "mist", family: "light", background: "#f2f8fc" },
    { stored: "neon", theme: "slate", family: "dark", background: "#0d151c" },
    { stored: "linen", theme: "paper", family: "light", background: "#f8f7f3" },
    { stored: "sakura", theme: "porcelain", family: "light", background: "#fbf8f3" },
    { stored: "cloud", theme: "mist", family: "light", background: "#f2f8fc" },
    { stored: "clear", theme: "graphite", family: "dark", background: "#101214" },
    { stored: "tokyonight", theme: "graphite", family: "dark", background: "#101214" },
  ])("paints $stored as $theme in $family", ({ stored, theme, family, background }) => {
    if (stored) localStorage.setItem("larpcode:theme", stored)
    run()

    expect(document.documentElement.dataset.theme).toBe(`larpcode-${theme}`)
    expect(document.documentElement.dataset.colorScheme).toBe(family)
    expect(document.documentElement.dataset.larpTheme).toBe(theme)
    expect(document.documentElement.dataset.larpAppearance).toBe(family)
    expect(document.documentElement.style.backgroundColor).toBe(background)
    expect(localStorage.getItem("larpcode:theme")).toBe(theme)
    expect(localStorage.getItem("opencode-theme-id")).toBe(`larpcode-${theme}`)
    expect(localStorage.getItem("opencode-color-scheme")).toBe(family)
    expect(document.getElementById("lc-theme-preload")).toBeNull()
  })

  test("normalizes a legacy vendor theme id", () => {
    localStorage.setItem("opencode-theme-id", "nightowl")
    run()

    expect(document.documentElement.dataset.theme).toBe("larpcode-graphite")
    expect(localStorage.getItem("larpcode:theme")).toBe("graphite")
  })
})
