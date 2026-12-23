// Missing-dependency detection for the desktop WARP proxy driver. The desktop
// main package cannot import @opencode/util directly, so this mirrors the
// failure wording the server/WARP setup emits and turns it into an actionable
// notification body.

const DEPENDENCY_ERROR_PATTERNS = [
  /missing (?:warp )?(?:masque )?dependenc/i,
  /\b(?:wireproxy|wgcf|usque|tor)(?: binary)? was not found\b/i,
  /was not found \(bundled/i,
  /not found \(bundled, managed/i,
  /could not install (?:wireproxy|wgcf|usque|tor|tor expert bundle)/i,
  /no (?:wireproxy|wgcf|usque|tor) build is available/i,
  /(?:warp(?: masque)?|tor) is not available (?:on|for) /i,
]

export type DependencyNotice = {
  readonly message: string
  readonly hint: string
}

export function isDependencyFailure(step: string | undefined, error: string | undefined): boolean {
  const normalized = step?.trim().toLowerCase()
  if (normalized === "dependency" || normalized?.startsWith("install-")) return true
  const text = error?.trim() ?? ""
  if (!text) return false
  return DEPENDENCY_ERROR_PATTERNS.some((pattern) => pattern.test(text))
}

export function missingDependencyNames(step: string | undefined, error: string | undefined): string[] {
  const text = `${step ?? ""} ${error ?? ""}`.toLowerCase()
  const names: string[] = []
  if (text.includes("usque")) names.push("usque")
  if (text.includes("wireproxy")) names.push("wireproxy")
  if (text.includes("wgcf")) names.push("wgcf")
  if (names.length > 0) return names
  const normalized = step?.trim().toLowerCase() ?? ""
  if (normalized.startsWith("install-")) {
    const id = normalized.slice("install-".length)
    if (id) return [id]
  }
  if (text.includes("masque")) return ["usque"]
  return ["wireproxy", "wgcf"]
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ""
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`
}

export function dependencyFailureNotice(input: {
  readonly step?: string
  readonly error?: string
}): DependencyNotice | undefined {
  if (!isDependencyFailure(input.step, input.error)) return undefined
  const names = missingDependencyNames(input.step, input.error)
  const message =
    names.length === 0
      ? "Cloudflare WARP cannot start because a required dependency is missing."
      : `Cloudflare WARP cannot start because ${joinNames(names)} ${
          names.length === 1 ? "is" : "are"
        } missing.`
  const masque = names.includes("usque")
  return {
    message,
    hint: masque
      ? "Open Settings → Network and run setup, switch the WARP protocol to WireGuard, or switch to Direct. In a terminal, run `larpcode egress setup`."
      : "Open Settings → Network and run setup, or switch to Direct. In a terminal, run `larpcode egress setup`.",
  }
}
