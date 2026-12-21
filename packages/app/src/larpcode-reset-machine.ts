// Reset & rotate lifecycle. One discriminated union tracks the request and
// the last honest rotation report; the component only turns events into
// requests and renders selectors.

export type RotationResult = {
  readonly status?: string
  readonly mode?: string
  readonly ip_before?: string | null
  readonly ip_after?: string
  readonly reason?: string
  readonly error?: string
  readonly step?: string
}

export type ResetRecord = {
  readonly at: number
  readonly servers: number
  readonly warp?: RotationResult
}

export type State =
  | { readonly status: "idle"; readonly last?: ResetRecord }
  | { readonly status: "running"; readonly attempt: number; readonly last?: ResetRecord }
  | { readonly status: "done"; readonly attempt: number; readonly record: ResetRecord }
  | { readonly status: "failed"; readonly attempt: number; readonly error: string; readonly last?: ResetRecord }

export type Event =
  | { readonly type: "start"; readonly attempt: number }
  | { readonly type: "done"; readonly attempt: number; readonly record: ResetRecord }
  | { readonly type: "failed"; readonly attempt: number; readonly error: string }
  | { readonly type: "dismiss" }
  | { readonly type: "restore"; readonly last: ResetRecord }
  | { readonly type: "disposed" }

export function initialState(): State {
  return { status: "idle" }
}

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "start":
      if (state.status === "running") return state
      return { status: "running", attempt: event.attempt, last: lastOf(state) }
    case "done":
      if (state.status !== "running" || state.attempt !== event.attempt) return state
      return { status: "done", attempt: event.attempt, record: event.record }
    case "failed":
      if (state.status !== "running" || state.attempt !== event.attempt) return state
      return { status: "failed", attempt: event.attempt, error: event.error, last: state.last }
    case "dismiss":
      if (state.status === "done") return { status: "idle", last: state.record }
      if (state.status === "failed") return { status: "idle", last: state.last }
      return state
    case "restore":
      if (state.status === "running") return state
      return { status: "idle", last: event.last }
    case "disposed":
      if (state.status === "running") return { status: "idle", last: state.last }
      return state
  }
}

/** Direct mode has no tunnel, so a reset there never produces a rotation result. */
export function rotationResultOf(result: RotationResult | undefined): RotationResult | undefined {
  if (!result || result.mode === "direct") return undefined
  // Manual resets bypass the auto-rotate cap. Older builds could persist the
  // cap refusal as a reset failure; it is not a rotation result to display.
  if (result.status === "failed" && result.step === "rate-limit") return undefined
  return result
}

/** Drop legacy Direct-mode and auto-cap refusals from persisted reset records. */
export function normalizeResetRecord(record: ResetRecord): ResetRecord {
  const warp = rotationResultOf(record.warp)
  return warp === record.warp ? record : { ...record, warp }
}

function lastOf(state: State): ResetRecord | undefined {
  if (state.status === "done") return state.record
  return state.last
}

export function isRunning(state: State): boolean {
  return state.status === "running"
}

export function errorOf(state: State): string | undefined {
  return state.status === "failed" ? state.error : undefined
}

export function lastRecord(state: State): ResetRecord | undefined {
  if (state.status === "done") return state.record
  return state.last
}

export function doneRecord(state: State): ResetRecord | undefined {
  return state.status === "done" ? state.record : undefined
}

export function toneOf(state: State): "neutral" | "accent" | "warning" | "danger" {
  if (state.status === "failed") return "danger"
  if (state.status === "done") {
    const status = rotationResultOf(state.record.warp)?.status
    if (status === "failed") return "danger"
    if (status === "same_ip" || status === "unverified" || status === "skipped") return "warning"
    return "accent"
  }
  if (state.status === "running") return "warning"
  return "neutral"
}
