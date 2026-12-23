import { authTokenFromCredentials } from "@/runtime/server/api"
import type { RotationResult } from "@/larpcode-reset-machine"

export type ResetLimitsResponse = {
  readonly ok?: boolean
  readonly warp?: RotationResult
  readonly egress?: RotationResult
  readonly error?: string
  readonly handler_error?: string
}

// Reset & rotate is always the non-destructive usage reset: clear local
// counters and rotate the selected tunnel while keeping sessions and projects.
// The destructive deep wipe is reserved for the explicit CLI reset --deep path.
export async function requestResetLimits(baseUrl: string, password?: string): Promise<ResetLimitsResponse> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (password) headers.authorization = `Basic ${authTokenFromCredentials({ password })}`
  const response = await fetch(new URL("/_larpcode/reset-limits?mode=rotate", baseUrl), {
    method: "POST",
    headers,
  })
  let body: ResetLimitsResponse | null = null
  try {
    body = (await response.json()) as ResetLimitsResponse
  } catch {
    /* Non-JSON error body. */
  }
  if (!response.ok || body?.ok === false) {
    throw new Error(body?.error || body?.handler_error || `HTTP ${response.status}`)
  }
  return body ?? { ok: true }
}
