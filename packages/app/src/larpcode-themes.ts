export type ThemeKit = {
  id: string
  label: string
  family: "dark" | "light"
  tagline: string
  bg: string
  accent: string
}

// Six curated kits. IDs are stable; legacy palette preferences are mapped
// through LEGACY_THEME_MAP so an existing localStorage value keeps working.
export const KITS: readonly ThemeKit[] = [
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
]

export const DEFAULT_THEME = "graphite"

/** Hex window background for the resolved kit; Electron only accepts hex/rgb/hsl, not OKLCH. */
export function desktopBackground(id: string | null | undefined, family: "dark" | "light" = "dark"): string {
  const resolved = id?.replace(/^larpcode-/, "")
  const kit =
    resolved && (KITS.some((item) => item.id === resolved) || LEGACY_THEME_MAP[resolved])
      ? themeKit(resolved)
      : defaultKitForFamily(family)
  return KIT_SEEDS[kit.id]!.bg
}

export const STORAGE_KEY = "larpcode:theme"

export const SCHEME_KEY = "larpcode:scheme"

export type SchemePreference = "system" | "light" | "dark"

export function readSchemePreference(): SchemePreference {
  if (typeof window === "undefined") return "system"
  try {
    const value = window.localStorage.getItem(SCHEME_KEY)
    return value === "light" || value === "dark" || value === "system" ? value : "system"
  } catch {
    return "system"
  }
}

export function saveSchemePreference(value: SchemePreference) {
  try {
    window.localStorage.setItem(SCHEME_KEY, value)
  } catch {
    /* Storage is optional. */
  }
}

export function systemFamily(): "dark" | "light" {
  if (typeof window === "undefined" || !window.matchMedia) return "dark"
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
}

export function resolveFamily(preference: SchemePreference): "dark" | "light" {
  return preference === "system" ? systemFamily() : preference
}

export function defaultKitForFamily(family: "dark" | "light"): ThemeKit {
  return KITS.find((kit) => kit.family === family) ?? KITS[0]!
}

/**
 * Hex seeds for the vendor theme resolver, which derives its legacy ramps in
 * hex. The curated OKLCH values live in `palette` and replace the v2 surfaces
 * through overrides; these are only the starting points.
 */
export const KIT_SEEDS: Readonly<
  Record<
    string,
    { bg: `#${string}`; accent: `#${string}`; text: `#${string}`; success: `#${string}`; warning: `#${string}`; error: `#${string}` }
  >
> = {
  graphite: {
    bg: "#101214",
    accent: "#a9b9ca",
    text: "#eceff2",
    success: "#73c385",
    warning: "#e1b75c",
    error: "#f97770",
  },
  slate: {
    bg: "#0d151c",
    accent: "#5fb8f2",
    text: "#eceff2",
    success: "#73c385",
    warning: "#e1b75c",
    error: "#f97770",
  },
  espresso: {
    bg: "#19120d",
    accent: "#e0ac79",
    text: "#eceff2",
    success: "#73c385",
    warning: "#e1b75c",
    error: "#f97770",
  },
  paper: {
    bg: "#f8f7f3",
    accent: "#303338",
    text: "#181b1f",
    success: "#15632f",
    warning: "#7d540a",
    error: "#a92227",
  },
  porcelain: {
    bg: "#fbf8f3",
    accent: "#a24b36",
    text: "#181b1f",
    success: "#15632f",
    warning: "#7d540a",
    error: "#a92227",
  },
  mist: {
    bg: "#f2f8fc",
    accent: "#296898",
    text: "#181b1f",
    success: "#15632f",
    warning: "#7d540a",
    error: "#a92227",
  },
}

export const LEGACY_THEME_MAP: Readonly<Record<string, string>> = {
  aurora: "slate",
  neon: "slate",
  prism: "slate",
  vapor: "slate",
  midnight: "slate",
  frost: "slate",
  ink: "graphite",
  obsidian: "graphite",
  phosphor: "graphite",
  forest: "graphite",
  clear: "graphite",
  ember: "espresso",
  oxblood: "espresso",
  linen: "paper",
  sakura: "porcelain",
  lavender: "porcelain",
  sand: "porcelain",
  cloud: "mist",
  mint: "mist",
  lagoon: "mist",
}

/** Resolve a stored theme ID, including a legacy palette ID, to one of the six kits. */
export function themeKit(id: string | null | undefined) {
  const resolved = id && KITS.some((kit) => kit.id === id) ? id : id ? LEGACY_THEME_MAP[id] : undefined
  return KITS.find((kit) => kit.id === resolved) ?? KITS[0]!
}

function mix(base: string, color: string, amount: number) {
  return `color-mix(in oklch, ${base} ${100 - amount}%, ${color} ${amount}%)`
}

export function palette(kit: ThemeKit): Record<string, string> {
  const light = kit.family === "light"
  const base = kit.bg
  const toward = light ? "oklch(0.2 0.01 260)" : "oklch(0.98 0.005 260)"
  const text = light ? "oklch(0.22 0.01 260)" : "oklch(0.95 0.005 260)"
  const onAccent = light ? "oklch(0.98 0.005 260)" : "oklch(0.16 0.01 260)"
  return {
    "bg-base": base,
    "bg-subtle": mix(base, toward, 4),
    "bg-layer-01": mix(base, toward, 7),
    "bg-layer-02": mix(base, toward, 11),
    "bg-layer-03": mix(base, toward, 15),
    accent: kit.accent,
    "accent-hover": mix(kit.accent, light ? "oklch(0.1 0 0)" : "oklch(1 0 0)", 12),
    "on-accent": onAccent,
    "text-base": text,
    "text-muted": mix(text, base, 28),
    "text-faint": mix(text, base, light ? 34 : 36),
    "border-base": mix(base, toward, 16),
    "border-strong": mix(base, toward, 34),
    danger: light ? "oklch(0.48 0.17 25)" : "oklch(0.72 0.16 25)",
    warn: light ? "oklch(0.48 0.12 75)" : "oklch(0.8 0.12 85)",
    success: light ? "oklch(0.44 0.11 150)" : "oklch(0.75 0.12 150)",
    "radius-sm": "8px",
    "radius-md": "12px",
    "radius-lg": "16px",
  }
}
