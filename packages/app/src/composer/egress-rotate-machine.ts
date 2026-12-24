// Manual rotation lifecycle for the composer's Rotate now control. One rotation runs at a time; the server owns the
// tunnel and this machine only tracks the request and the feedback it still owes the user.

export type RotateOutcome = "rotated" | "same_ip" | "unverified"

export type RotateState =
  | { readonly status: "idle"; readonly issued: number }
  | { readonly status: "rotating"; readonly attempt: number }

export type RotateEvent =
  | { readonly type: "rotate.requested" }
  | { readonly type: "rotate.succeeded"; readonly attempt: number; readonly outcome: RotateOutcome }
  | { readonly type: "rotate.failed"; readonly attempt: number; readonly error: string }
  | { readonly type: "disposed" }

export type RotateEffect =
  | { readonly type: "rotate.run"; readonly attempt: number }
  | { readonly type: "toast.pending.show" }
  | { readonly type: "toast.pending.dismiss" }
  | { readonly type: "toast.rotated" }
  | { readonly type: "toast.same_ip" }
  | { readonly type: "toast.unverified" }
  | { readonly type: "toast.failed"; readonly error: string }

export type RotateTransition = {
  readonly state: RotateState
  readonly effects: readonly RotateEffect[]
}

export function initialRotateState(): RotateState {
  return { status: "idle", issued: 0 }
}

export function isRotating(state: RotateState): boolean {
  return state.status === "rotating"
}

export function transitionRotate(state: RotateState, event: RotateEvent): RotateTransition {
  if (event.type === "rotate.requested") {
    if (state.status === "rotating") return { state, effects: [] }
    const attempt = state.issued + 1
    return {
      state: { status: "rotating", attempt },
      effects: [{ type: "toast.pending.show" }, { type: "rotate.run", attempt }],
    }
  }

  if (event.type === "disposed") {
    if (state.status !== "rotating") return { state, effects: [] }
    return {
      state: { status: "idle", issued: state.attempt },
      effects: [{ type: "toast.pending.dismiss" }],
    }
  }

  if (state.status !== "rotating" || state.attempt !== event.attempt) return { state, effects: [] }

  if (event.type === "rotate.failed") {
    return {
      state: { status: "idle", issued: state.attempt },
      effects: [
        { type: "toast.pending.dismiss" },
        { type: "toast.failed", error: event.error },
      ],
    }
  }

  return {
    state: { status: "idle", issued: state.attempt },
    effects: [
      { type: "toast.pending.dismiss" },
      event.outcome === "rotated"
        ? { type: "toast.rotated" }
        : event.outcome === "same_ip"
          ? { type: "toast.same_ip" }
          : { type: "toast.unverified" },
    ],
  }
}
