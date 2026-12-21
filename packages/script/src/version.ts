// Display-version resolution shared by every build script.
//
// The repo-root `VERSION` file is the source of truth for what users see. A
// release pipeline may pass a concrete `OPENCODE_VERSION`, but preview build
// numbers (`0.0.0-*`) are artifact metadata only and never become the display
// version.

const DISPLAY_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function isDisplayVersion(value: string | undefined): value is string {
  return value !== undefined && DISPLAY_VERSION.test(value)
}

export function isPreviewVersion(value: string | undefined) {
  return value?.startsWith("0.0.0-") ?? false
}

export function resolveDisplayVersion(input: {
  readonly envVersion?: string
  readonly rootVersion?: string
  readonly preview: boolean
}): string {
  const env = input.envVersion?.trim()

  if (env) {
    if (isPreviewVersion(env)) {
      // Build metadata, not a display version. Fall through to VERSION.
    } else if (isDisplayVersion(env)) {
      return env
    } else {
      throw new Error(`OPENCODE_VERSION must be semver-like, got '${env}'`)
    }
  }

  const root = input.rootVersion?.trim()

  if (isDisplayVersion(root)) return root

  if (input.preview) return "0.0.0-dev"

  throw new Error(
    root
      ? `VERSION must be semver-like, got '${root}'`
      : "VERSION is missing or empty; release builds require a root VERSION file",
  )
}
