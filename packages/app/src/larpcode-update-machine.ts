// Update lifecycle for the titlebar badge and About/Settings row. The main
// process owns the download; this machine only observes availability and the
// install handoff.

export type UpdateInfo = { readonly version: string }

export type State =
  | { readonly status: "idle" }
  | { readonly status: "ready"; readonly info: UpdateInfo }
  | { readonly status: "installing"; readonly info: UpdateInfo; readonly attempt: number }
  | { readonly status: "failed"; readonly info: UpdateInfo; readonly attempt: number; readonly error: string }

export type Event =
  | { readonly type: "available"; readonly info: UpdateInfo }
  | { readonly type: "install"; readonly attempt: number }
  | { readonly type: "installed"; readonly attempt: number }
  | { readonly type: "failed"; readonly attempt: number; readonly error: string }
  | { readonly type: "clear-error"; readonly attempt: number }
  | { readonly type: "disposed" }

export function initialState(): State {
  return { status: "idle" }
}

export function transition(state: State, event: Event): State {
  switch (event.type) {
    case "available":
      if (state.status === "installing") return state
      if (state.status !== "idle" && state.info.version === event.info.version) return state
      return { status: "ready", info: event.info }
    case "install":
      if (state.status === "installing") return state
      if (state.status === "idle") return state
      return { status: "installing", info: state.info, attempt: event.attempt }
    case "installed":
      if (state.status !== "installing" || state.attempt !== event.attempt) return state
      return state
    case "failed":
      if (state.status !== "installing" || state.attempt !== event.attempt) return state
      return { status: "failed", info: state.info, attempt: state.attempt, error: event.error }
    case "clear-error":
      if (state.status !== "failed" || state.attempt !== event.attempt) return state
      return { status: "ready", info: state.info }
    case "disposed":
      if (state.status === "installing") return { status: "ready", info: state.info }
      return state
  }
}

export function infoOf(state: State): UpdateInfo | undefined {
  return state.status === "idle" ? undefined : state.info
}

export function isInstalling(state: State): boolean {
  return state.status === "installing"
}

export function errorOf(state: State): string | undefined {
  return state.status === "failed" ? state.error : undefined
}
