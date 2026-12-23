import { describe, expect, test } from "bun:test"
import { DEFAULT_THEME, KITS, KIT_SEEDS, LEGACY_THEME_MAP, desktopBackground, palette, themeKit } from "./larpcode-themes"

describe("LarpCode theme kits", () => {
  test("ships the six curated kits with the locked metadata", () => {
    expect(
      KITS.map(({ id, label, family, tagline, bg, accent }) => ({ id, label, family, tagline, bg, accent })),
    ).toEqual([
      {
        id: "graphite",
        label: "Graphite",
        family: "dark",
        tagline: "Neutral, made for focus",
        bg: "oklch(0.18 0.005 260)",
        accent: "oklch(0.78 0.03 250)",
      },
      {
        id: "slate",
        label: "Slate",
        family: "dark",
        tagline: "Cool blue-grey",
        bg: "oklch(0.19 0.02 250)",
        accent: "oklch(0.75 0.12 240)",
      },
      {
        id: "espresso",
        label: "Espresso",
        family: "dark",
        tagline: "Warm and restrained",
        bg: "oklch(0.19 0.015 60)",
        accent: "oklch(0.78 0.09 65)",
      },
      {
        id: "paper",
        label: "Paper",
        family: "light",
        tagline: "A clean page",
        bg: "oklch(0.975 0.005 90)",
        accent: "oklch(0.32 0.01 260)",
      },
      {
        id: "porcelain",
        label: "Porcelain",
        family: "light",
        tagline: "Warm minimalism",
        bg: "oklch(0.98 0.008 80)",
        accent: "oklch(0.52 0.12 35)",
      },
      {
        id: "mist",
        label: "Mist",
        family: "light",
        tagline: "Daylight blue",
        bg: "oklch(0.975 0.008 240)",
        accent: "oklch(0.5 0.1 245)",
      },
    ])
    expect(DEFAULT_THEME).toBe("graphite")
  })

  test.each([
    { stored: "aurora", kit: "slate" },
    { stored: "neon", kit: "slate" },
    { stored: "prism", kit: "slate" },
    { stored: "vapor", kit: "slate" },
    { stored: "midnight", kit: "slate" },
    { stored: "frost", kit: "slate" },
    { stored: "ink", kit: "graphite" },
    { stored: "obsidian", kit: "graphite" },
    { stored: "phosphor", kit: "graphite" },
    { stored: "forest", kit: "graphite" },
    { stored: "clear", kit: "graphite" },
    { stored: "ember", kit: "espresso" },
    { stored: "oxblood", kit: "espresso" },
    { stored: "linen", kit: "paper" },
    { stored: "sakura", kit: "porcelain" },
    { stored: "lavender", kit: "porcelain" },
    { stored: "sand", kit: "porcelain" },
    { stored: "cloud", kit: "mist" },
    { stored: "mint", kit: "mist" },
    { stored: "lagoon", kit: "mist" },
  ])("maps legacy $stored to $kit", ({ stored, kit }) => {
    expect(LEGACY_THEME_MAP[stored]).toBe(kit)
    expect(themeKit(stored).id).toBe(kit)
  })

  test("current and unknown IDs resolve predictably", () => {
    for (const kit of KITS) expect(themeKit(kit.id)).toBe(kit)
    expect(themeKit("does-not-exist").id).toBe("graphite")
    expect(themeKit(undefined).id).toBe("graphite")
    expect(themeKit(null).id).toBe("graphite")
  })

  test("palette derives surfaces with the shared radii", () => {
    for (const kit of KITS) {
      const values = palette(kit)
      expect(values["bg-base"]).toBe(kit.bg)
      expect(values["radius-sm"]).toBe("8px")
      expect(values["radius-md"]).toBe("12px")
      expect(values["radius-lg"]).toBe("16px")
      for (const token of ["bg-subtle", "bg-layer-01", "bg-layer-02", "bg-layer-03", "border-base", "border-strong"]) {
        expect(values[token]).toStartWith("color-mix(in oklch,")
      }
    }
  })

  test("desktop window background resolves each kit to an opaque hex seed", () => {
    for (const kit of KITS) {
      expect(desktopBackground(kit.id, kit.family)).toBe(KIT_SEEDS[kit.id]!.bg)
      expect(desktopBackground(`larpcode-${kit.id}`, kit.family)).toBe(KIT_SEEDS[kit.id]!.bg)
    }
    expect(desktopBackground("linen", "dark")).toBe(KIT_SEEDS.paper!.bg)
    expect(desktopBackground("clear", "light")).toBe(KIT_SEEDS.graphite!.bg)
    expect(desktopBackground(undefined, "dark")).toBe(KIT_SEEDS.graphite!.bg)
    expect(desktopBackground(undefined, "light")).toBe(KIT_SEEDS.paper!.bg)
    expect(desktopBackground("unknown", "dark")).toBe(KIT_SEEDS.graphite!.bg)
    expect(desktopBackground("unknown", "light")).toBe(KIT_SEEDS.paper!.bg)
    for (const kit of KITS) expect(KIT_SEEDS[kit.id]!.bg).toMatch(/^#[0-9a-f]{6}$/)
  })
})
