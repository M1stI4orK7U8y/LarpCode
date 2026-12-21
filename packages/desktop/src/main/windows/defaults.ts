import { desktopZoomLevels } from "@opencode/app/desktop-menu"
import { nativeTheme, type BrowserWindowConstructorOptions } from "electron"
import { Predicate } from "effect"
import { BACKGROUND_COLOR_KEY, ZOOM_LEVEL_KEY } from "../storage/keys"
import { getStore } from "../storage/store"

// Frame defaults shared by the early window (created on ready, before the renderer exists) and the
// full window setup in appearance.ts, so both draw the same frame.

// Match the renderer's 44px titlebar and the native Windows overlay.
export const titlebarHeight = 44

const DEFAULT_DARK_BACKGROUND = "#101214"
const DEFAULT_LIGHT_BACKGROUND = "#f8f7f3"

export function tone() {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light"
}

// The colour the renderer reported on its last run, or the default kit's for the system tone, so
// a window shown before the renderer paints already has the right background.
export function storedBackgroundColor() {
  const saved = savedBackgroundColor()

  if (saved !== undefined) return saved

  return tone() === "dark" ? DEFAULT_DARK_BACKGROUND : DEFAULT_LIGHT_BACKGROUND
}

// The colour the renderer reported on its last run, if it ever did. A legacy transparent
// value from the removed Clear kit is ignored so those windows boot opaque.
export function savedBackgroundColor() {
  const stored = getStore().get(BACKGROUND_COLOR_KEY)

  return Predicate.isString(stored) && stored !== "#00000000" && stored !== "transparent" ? stored : undefined
}

// The zoom level chosen in settings or with Zoom In and Zoom Out, or 100% when none was saved.
export function storedZoomLevel() {
  const stored = getStore().get(ZOOM_LEVEL_KEY)

  return desktopZoomLevels.find((level) => level === stored) ?? 1
}

export function titlebarOverlay(mode: "light" | "dark" = tone(), zoom = 1) {
  return {
    color: "#00000000",
    symbolColor: mode === "dark" ? "white" : "black",
    height: Math.max(titlebarHeight, Math.round(titlebarHeight * zoom)),
  }
}

// macOS and Windows hide the titlebar; Windows draws its window controls in an overlay sized to the zoom.
export function platformFrame(mode: "light" | "dark", zoom: number) {
  const frame: BrowserWindowConstructorOptions = {}

  if (process.platform === "darwin") {
    frame.titleBarStyle = "hidden"
    frame.trafficLightPosition = { x: 14, y: 14 }
  }

  if (process.platform === "win32") {
    frame.frame = false
    frame.titleBarStyle = "hidden"
    frame.titleBarOverlay = titlebarOverlay(mode, zoom)
    // DWM rounds every top-level window on Windows 11. On a per-pixel
    // transparent surface that is another full-window pass on every move and
    // resize, and the corner is invisible anyway because the app paints its
    // own radii inside.
    frame.roundedCorners = false
  }

  return frame
}
