import {
  DEFAULT_THEME,
  defaultKitForFamily,
  palette,
  readSchemePreference,
  resolveFamily,
  saveSchemePreference,
  SCHEME_KEY,
  STORAGE_KEY,
  themeKit,
  type SchemePreference,
} from "./larpcode-themes"
type ThemeBridge = { themeGet?: () => Promise<string | null>; themeSet?: (id: string) => Promise<{ ok: boolean }> }
function bridge() {
  return (window as unknown as { electron?: { larpcode?: ThemeBridge } }).electron?.larpcode
}
function normalize(id: string | null | undefined) {
  return themeKit(id?.replace(/^larpcode-/, "")).id
}
export function readTheme() {
  if (typeof window === "undefined") return DEFAULT_THEME
  try {
    return normalize(window.localStorage.getItem(STORAGE_KEY))
  } catch {
    return DEFAULT_THEME
  }
}
let writes: Promise<unknown> = Promise.resolve()
export function applyTheme(id: string, persist = true) {
  if (typeof document === "undefined") return
  const kit = themeKit(id)
  const root = document.documentElement
  const background = palette(kit)["bg-base"]!
  root.dataset.larpTheme = kit.id
  root.dataset.larpAppearance = kit.family
  root.style.colorScheme = kit.family
  root.style.backgroundColor = background
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute("content", background)
  Object.entries(palette(kit)).forEach(([key, value]) => root.style.setProperty(`--kit-${key}`, value))
  if (persist) {
    try {
      window.localStorage.setItem(STORAGE_KEY, kit.id)
      // Keep the vendor theme id aligned so the preload and the theme
      // provider agree on the first paint after a reload.
      window.localStorage.setItem("opencode-theme-id", `larpcode-${kit.id}`)
      window.localStorage.setItem("opencode-color-scheme", kit.family)
    } catch {
      /* IPC can still save the preference. */
    }
    // Serial writes ensure rapid selections finish in selection order.
    writes = writes.then(() => bridge()?.themeSet?.(kit.id)).catch(() => undefined)
  }
  window.dispatchEvent(new CustomEvent("larpcode:theme-changed", { detail: kit.id }))
}
export function applyThemeSelection(id: string) {
  const kit = themeKit(id)
  saveSchemePreference(kit.family)
  applyTheme(kit.id)
  window.dispatchEvent(new CustomEvent("larpcode:scheme-changed", { detail: kit.family }))
}
export function applyScheme(preference: SchemePreference) {
  saveSchemePreference(preference)
  const family = resolveFamily(preference)
  const current = themeKit(document.documentElement.dataset.larpTheme ?? readTheme())
  if (current.family !== family) applyTheme(defaultKitForFamily(family).id)
  window.dispatchEvent(new CustomEvent("larpcode:scheme-changed", { detail: preference }))
}
export function ensureSchemeFamily() {
  let stored: string | null = null
  try {
    stored = window.localStorage.getItem(SCHEME_KEY)
  } catch {
    /* Storage is optional. */
  }
  const current = themeKit(document.documentElement.dataset.larpTheme ?? readTheme())
  if (!stored) {
    saveSchemePreference(current.family)
    return
  }
  const preference = readSchemePreference()
  if (resolveFamily(preference) !== current.family) applyScheme(preference)
}
export function watchScheme() {
  const media = window.matchMedia?.("(prefers-color-scheme: dark)")
  if (!media) return () => {}
  const onChange = () => {
    if (readSchemePreference() === "system") applyScheme("system")
  }
  media.addEventListener("change", onChange)
  return () => media.removeEventListener("change", onChange)
}
// HMR guard. Vite re-executes this module on every edit in dev, and without a
// sentinel the module-level `storage` listener stacks — N edits land N
// listeners, so one cross-tab event runs applyTheme N times. A window-scoped
// boolean makes the side-effect block idempotent across re-executions.
if (typeof document !== "undefined" && !(window as { __larpThemeRuntimeInstalled?: boolean }).__larpThemeRuntimeInstalled) {
  (window as { __larpThemeRuntimeInstalled?: boolean }).__larpThemeRuntimeInstalled = true
  applyTheme(readTheme(), false)
  // A delayed startup read must never overwrite a user's newer selection.
  let chosen = false
  const onChoice = () => {
    chosen = true
  }
  window.addEventListener("larpcode:theme-changed", onChoice)
  Promise.resolve(bridge()?.themeGet?.())
    .then((id) => {
      if (!chosen && id) {
        const kit = normalize(id)
        applyTheme(kit, false)
        try {
          window.localStorage.setItem(STORAGE_KEY, kit)
        } catch {
          /* Storage is optional. */
        }
      }
    })
    .catch(() => undefined)
    .finally(() => window.removeEventListener("larpcode:theme-changed", onChoice))
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY) applyTheme(normalize(event.newValue), false)
  })
}
