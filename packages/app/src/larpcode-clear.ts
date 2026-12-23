// Wallpaper preferences. The image lives in IndexedDB (localStorage is far
// too small for a photo); the setting records whether one is used. Wallpaper
// no longer implies a transparent window or a glass theme: it is painted
// dimmed behind the solid app surfaces.
export type ClearSettings = {
  wallpaper: "none" | "custom"
}

const KEY = "larpcode:clear"
const DB_NAME = "larpcode-clear"
const STORE = "wallpaper"
const RECORD = "image"
const MAX_BYTES = 20 * 1024 * 1024
const TYPES = ["image/png", "image/jpeg", "image/webp"]

export const WALLPAPER_EVENT = "larpcode:wallpaper-changed"

export const CLEAR_DEFAULTS: ClearSettings = { wallpaper: "none" }

let objectUrl: string | undefined

export function readClear(): ClearSettings {
  if (typeof window === "undefined") return CLEAR_DEFAULTS
  try {
    const raw = JSON.parse(window.localStorage.getItem(KEY) ?? "null") as Partial<ClearSettings> | null
    return { wallpaper: raw?.wallpaper === "custom" ? "custom" : "none" }
  } catch {
    return CLEAR_DEFAULTS
  }
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return database().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = run(db.transaction(STORE, mode).objectStore(STORE))
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      }),
  )
}

export type WallpaperSaveError =
  | { readonly code: "type" }
  | { readonly code: "size" }
  | { readonly code: "save"; readonly detail: string }

export async function saveWallpaper(file: File): Promise<WallpaperSaveError | undefined> {
  if (!TYPES.includes(file.type)) return { code: "type" }
  if (file.size > MAX_BYTES) return { code: "size" }
  try {
    await transaction("readwrite", (store) => store.put(file, RECORD))
    flush()
    return undefined
  } catch (error) {
    return { code: "save", detail: String(error) }
  }
}

export async function clearWallpaper() {
  try {
    await transaction("readwrite", (store) => store.delete(RECORD))
  } catch {
    /* Nothing stored. */
  }
  flush()
  if (typeof document !== "undefined") {
    document.documentElement.style.removeProperty("--wallpaper")
    document.documentElement.dataset.wallpaper = "none"
  }
}

export async function hasWallpaper() {
  try {
    return (await transaction("readonly", (store) => store.get(RECORD))) != null
  } catch {
    return false
  }
}

function flush() {
  if (objectUrl) URL.revokeObjectURL(objectUrl)
  objectUrl = undefined
}

async function wallpaperUrl() {
  flush()
  const file = await transaction<File | undefined>("readonly", (store) => store.get(RECORD))
  if (!(file instanceof Blob)) return undefined
  objectUrl = URL.createObjectURL(file)
  return objectUrl
}

export async function applyWallpaper(mode: ClearSettings["wallpaper"], force = false) {
  if (typeof document === "undefined") return
  const root = document.documentElement
  if (mode !== "custom") {
    root.style.removeProperty("--wallpaper")
    root.dataset.wallpaper = "none"
    return
  }
  if (objectUrl && !force) {
    root.style.setProperty("--wallpaper", `url("${objectUrl}")`)
    root.dataset.wallpaper = "custom"
    return
  }
  const url = await wallpaperUrl()
  if (!url) {
    root.style.removeProperty("--wallpaper")
    root.dataset.wallpaper = "none"
    return
  }
  root.style.setProperty("--wallpaper", `url("${url}")`)
  root.dataset.wallpaper = "custom"
}

export function saveClear(settings: ClearSettings) {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    /* Storage is optional; the inline properties still apply this session. */
  }
  window.dispatchEvent(new CustomEvent(WALLPAPER_EVENT, { detail: settings }))
  void applyWallpaper(settings.wallpaper)
}

/** Apply the stored wallpaper once at app boot and keep it in sync with settings. */
export function installWallpaper() {
  void applyWallpaper(readClear().wallpaper)
  const onChanged = (event: Event) => {
    const detail = (event as CustomEvent<ClearSettings>).detail
    void applyWallpaper(detail?.wallpaper ?? readClear().wallpaper)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY) void applyWallpaper(readClear().wallpaper)
  }
  window.addEventListener(WALLPAPER_EVENT, onChanged)
  window.addEventListener("storage", onStorage)
  return () => {
    window.removeEventListener(WALLPAPER_EVENT, onChanged)
    window.removeEventListener("storage", onStorage)
  }
}
