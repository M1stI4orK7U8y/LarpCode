/** How long "Reset failed, retry" stays before the button returns to its default label. */
export const USAGE_RESET_FAILURE_MS = 6_000

export type UsageResetLabelKey =
  | "usage.reset.action"
  | "usage.reset.running"
  | "usage.reset.done"
  | "usage.reset.failed"

/**
 * The Usage dialog's Reset limits button. `attempt` advances on every click so a result from an earlier request can
 * never settle the current one. A failed attempt dwells before returning to idle; closing the dialog disposes it.
 */
export type UsageResetState =
  | { readonly status: "idle"; readonly attempt: number }
  | { readonly status: "running"; readonly attempt: number }
  | { readonly status: "done"; readonly attempt: number }
  | { readonly status: "failed"; readonly attempt: number }
  | { readonly status: "disposed" }

export type UsageResetEvent =
  /** The user clicked reset. A plugin server without a loopback HTTP endpoint cannot reset, so nothing starts. */
  | { readonly type: "reset.requested"; readonly supported: boolean }
  | { readonly type: "reset.succeeded"; readonly attempt: number }
  | { readonly type: "reset.failed"; readonly attempt: number }
  | { readonly type: "failure.dwelled"; readonly attempt: number }
  | { readonly type: "disposed" }

export type UsageResetEffect =
  /** Calls the reset endpoint. */
  | { readonly type: "request"; readonly attempt: number }
  /** Refreshes cached usage limits and session usage totals after a successful reset. */
  | { readonly type: "refresh" }
  | { readonly type: "failure.timer.start"; readonly attempt: number; readonly timeoutMs: number }
  | { readonly type: "failure.timer.stop" }

export type UsageResetTransition = { readonly state: UsageResetState; readonly effects: readonly UsageResetEffect[] }

export type UsageResetView = {
  readonly status: Exclude<UsageResetState["status"], "disposed">
  readonly labelKey: UsageResetLabelKey
  readonly disabled: boolean
}

const NONE: readonly UsageResetEffect[] = []

export function startUsageReset(): UsageResetTransition {
  return { state: { status: "idle", attempt: 0 }, effects: NONE }
}

export function transitionUsageReset(state: UsageResetState, event: UsageResetEvent): UsageResetTransition {
  if (state.status === "disposed") return { state, effects: NONE }

  if (event.type === "disposed")
    return {
      state: { status: "disposed" },
      effects: state.status === "failed" ? [{ type: "failure.timer.stop" }] : NONE,
    }

  if (event.type === "reset.requested") {
    if (!event.supported || state.status === "running") return { state, effects: NONE }
    const attempt = state.attempt + 1
    return {
      state: { status: "running", attempt },
      effects: [
        ...(state.status === "failed" ? ([{ type: "failure.timer.stop" }] as const) : []),
        { type: "request", attempt },
      ],
    }
  }

  if (event.type === "failure.dwelled") {
    if (state.status !== "failed" || event.attempt !== state.attempt) return { state, effects: NONE }
    return { state: { status: "idle", attempt: state.attempt }, effects: NONE }
  }

  if (state.status !== "running" || event.attempt !== state.attempt) return { state, effects: NONE }

  if (event.type === "reset.succeeded")
    return { state: { status: "done", attempt: state.attempt }, effects: [{ type: "refresh" }] }

  return {
    state: { status: "failed", attempt: state.attempt },
    effects: [{ type: "failure.timer.start", attempt: state.attempt, timeoutMs: USAGE_RESET_FAILURE_MS }],
  }
}

export function selectUsageResetView(state: UsageResetState): UsageResetView {
  if (state.status === "running") return { status: "running", labelKey: "usage.reset.running", disabled: true }

  if (state.status === "done") return { status: "done", labelKey: "usage.reset.done", disabled: false }

  if (state.status === "failed") return { status: "failed", labelKey: "usage.reset.failed", disabled: false }

  if (state.status === "disposed") return { status: "idle", labelKey: "usage.reset.action", disabled: true }

  return { status: "idle", labelKey: "usage.reset.action", disabled: false }
}
