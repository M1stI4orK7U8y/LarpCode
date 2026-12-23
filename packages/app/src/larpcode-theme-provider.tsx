import { createEffect, onCleanup, onMount } from "solid-js"
import { useTheme } from "@opencode/ui/theme/context"
import type { DesktopTheme, ThemeVariant } from "@opencode/ui/theme/types"
import { installWallpaper } from "./larpcode-clear"
import { KITS, KIT_SEEDS, palette, themeKit, type ThemeKit } from "./larpcode-themes"
import { applyTheme, ensureSchemeFamily, readTheme, watchScheme } from "./larpcode-theme-runtime"

const PREFIX = "larpcode-"

/**
 * A vendor theme built from one curated kit. The seeds give the upstream
 * resolver a coherent hex ramp; the v2 overrides replace the surfaces the
 * redesign owns with the exact OKLCH palette. Upstream writes these tokens
 * into its own `#oc-theme` sheet, so the brand values win without a cascade
 * fight against an unlayered, higher-specificity rule.
 */
export function nativeTheme(kit: ThemeKit): DesktopTheme {
  const p = palette(kit)
  const seeds = KIT_SEEDS[kit.id]!
  const variant: ThemeVariant = {
    palette: {
      neutral: seeds.bg,
      ink: seeds.text,
      primary: seeds.accent,
      accent: seeds.accent,
      interactive: seeds.accent,
      success: seeds.success,
      warning: seeds.warning,
      error: seeds.error,
      info: seeds.accent,
    },
    v2Overrides: {
      "v2-background-bg-base": p["bg-base"]!,
      "v2-background-bg-deep": p["bg-base"]!,
      "v2-background-bg-subtle": p["bg-subtle"]!,
      "v2-background-bg-layer-01": p["bg-layer-01"]!,
      "v2-background-bg-layer-02": p["bg-layer-02"]!,
      "v2-background-bg-layer-03": p["bg-layer-03"]!,
      "v2-background-bg-layer-04": p["bg-layer-03"]!,
      "v2-background-bg-accent": p.accent!,
      "v2-background-bg-button-neutral": p["bg-layer-01"]!,
      "v2-background-bg-contrast": p["text-base"]!,
      "v2-background-bg-inverse": p["text-base"]!,
      "v2-background-bg-icon-button-contrast": p["bg-layer-02"]!,
      "v2-background-bg-code-path": p["bg-layer-01"]!,
      "v2-text-text-base": p["text-base"]!,
      "v2-text-text-muted": p["text-muted"]!,
      "v2-text-text-faint": p["text-faint"]!,
      "v2-text-text-contrast": p["on-accent"]!,
      "v2-text-text-accent": p.accent!,
      "v2-text-text-accent-hover": p["accent-hover"]!,
      "v2-text-text-success": p.success!,
      "v2-text-text-warning": p.warn!,
      "v2-text-text-danger": p.danger!,
      "v2-icon-icon-base": p["text-base"]!,
      "v2-icon-icon-muted": p["text-muted"]!,
      "v2-icon-icon-faint": p["text-faint"]!,
      "v2-icon-icon-accent": p.accent!,
      "v2-icon-icon-contrast": p["on-accent"]!,
      "v2-border-border-base": p["border-base"]!,
      "v2-border-border-muted": p["border-base"]!,
      "v2-border-border-strong": p["border-strong"]!,
      "v2-border-border-focus": p.accent!,
      "v2-overlay-simple-overlay-hover": `color-mix(in oklch, ${p.accent} 8%, transparent)`,
      "v2-overlay-simple-overlay-pressed": `color-mix(in oklch, ${p.accent} 14%, transparent)`,
      "v2-overlay-simple-overlay-contrast-hover": `color-mix(in oklch, ${p.accent} 16%, transparent)`,
      "v2-overlay-simple-overlay-contrast-pressed": `color-mix(in oklch, ${p.accent} 24%, transparent)`,
      "v2-overlay-simple-overlay-scrim": `color-mix(in oklch, ${p["bg-base"]} 55%, transparent)`,
      "v2-state-bg-info": `color-mix(in oklch, ${p.accent} 18%, transparent)`,
      "v2-state-fg-info": p.accent!,
      "v2-state-bg-danger": `color-mix(in oklch, ${p.danger} 14%, transparent)`,
      "v2-state-fg-danger": p.danger!,
      "v2-accent": p.accent!,
      "v2-accent-hover": p["accent-hover"]!,
      "v2-accent-pressed": p.accent!,
    },
  }

  return { id: `${PREFIX}${kit.id}`, name: kit.label, light: variant, dark: variant }
}

function paint(kit: ThemeKit) {
  const root = document.documentElement
  const background = palette(kit)["bg-base"]!
  root.style.backgroundColor = background
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute("content", background)
}

export function LarpcodeThemeProvider() {
  const theme = useTheme()
  const unregister = KITS.map((kit) => theme.registerTheme(nativeTheme(kit)))

  const sync = () => {
    const current = theme.themeId()
    const upstream = current.startsWith(PREFIX) ? current.slice(PREFIX.length) : current
    const kit = themeKit(document.documentElement.dataset.larpTheme ?? upstream ?? readTheme())
    if (current !== `${PREFIX}${kit.id}`) theme.setTheme(`${PREFIX}${kit.id}`)
    if (theme.colorScheme() !== kit.family) theme.setColorScheme(kit.family)
  }

  onMount(() => {
    ensureSchemeFamily()
    sync()
    const stopWallpaper = installWallpaper()
    const stopScheme = watchScheme()
    window.addEventListener("larpcode:theme-changed", sync)
    onCleanup(() => {
      stopWallpaper()
      stopScheme()
      window.removeEventListener("larpcode:theme-changed", sync)
    })
  })

  createEffect(() => {
    const current = theme.themeId()
    if (!current.startsWith(PREFIX)) return
    const kit = themeKit(current.slice(PREFIX.length))
    if (document.documentElement.dataset.larpTheme !== kit.id) applyTheme(kit.id, false)
    // The upstream sheet paints a fixed near-black/near-white html background.
    // Keep the window and overscroll on the kit's own base instead.
    paint(kit)
  })

  onCleanup(() => {
    unregister.forEach((dispose) => dispose())
  })
  return null
}
