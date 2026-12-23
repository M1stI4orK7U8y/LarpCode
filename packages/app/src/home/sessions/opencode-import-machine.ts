import type { SessionInfo } from "@opencode/client/promise"
import type { ServerConnection } from "@/runtime/server/registry"
import type {
  OpenCodeImportList,
  OpenCodeImportPrepared,
  OpenCodeImportSession,
} from "@/runtime/platform/platform"

/** Where an import was started, so it lands and opens where the user asked. */
export type OpenCodeImportTarget = {
  readonly conn: ServerConnection.Any
  readonly directory: string
}

type OpenCodeImportListState = {
  readonly attempt: number
  readonly target: OpenCodeImportTarget
  readonly list: OpenCodeImportList
}

type OpenCodeImportSessionState = OpenCodeImportListState & {
  readonly session: OpenCodeImportSession
}

/**
 * Importing one session out of an installed OpenCode profile:
 * - `loading`/`error`/`ready` cover reading the desktop catalogue; `retry` returns from an error.
 * - `preparing` reserves fresh message ids in the main process and returns a token.
 * - `importing` reads pages through that token and uploads them in batches. The dialog closes and opens the new
 *   session when the last batch lands. Dismissing cancels the run, releases the token and removes any partial session.
 * - `disposed` is terminal: Home unmounted while the dialog was open.
 */
export type OpenCodeImportState =
  | { readonly status: "idle"; readonly attempt: number }
  | { readonly status: "loading"; readonly attempt: number; readonly target: OpenCodeImportTarget }
  | OpenCodeImportListState & { readonly status: "ready" }
  | {
      readonly status: "error"
      readonly attempt: number
      readonly target: OpenCodeImportTarget
      readonly cause: unknown
    }
  | (OpenCodeImportSessionState & { readonly status: "preparing" })
  | (OpenCodeImportSessionState & {
      readonly status: "importing"
      readonly token: string
      readonly info: OpenCodeImportPrepared["info"]
      readonly title: string
      readonly total: number
      readonly done: number
      readonly imported: SessionInfo | undefined
    })
  | { readonly status: "disposed" }

export type OpenCodeImportEvent =
  | { readonly type: "import.requested"; readonly target: OpenCodeImportTarget }
  | { readonly type: "list.succeeded"; readonly attempt: number; readonly list: OpenCodeImportList }
  | { readonly type: "list.failed"; readonly attempt: number; readonly cause: unknown }
  | { readonly type: "retry.requested"; readonly attempt: number }
  | { readonly type: "session.selected"; readonly attempt: number; readonly session: OpenCodeImportSession }
  | {
      readonly type: "prepare.succeeded"
      readonly attempt: number
      readonly token: string
      readonly info: OpenCodeImportPrepared["info"]
      readonly title: string
      readonly total: number
    }
  | { readonly type: "prepare.failed"; readonly attempt: number; readonly cause: unknown }
  /** The first batch created the server session. Kept so a failure or dismissal can remove the partial transcript. */
  | { readonly type: "import.created"; readonly attempt: number; readonly session: SessionInfo }
  | { readonly type: "import.progress"; readonly attempt: number; readonly done: number }
  | { readonly type: "import.succeeded"; readonly attempt: number; readonly session: SessionInfo }
  | { readonly type: "import.failed"; readonly attempt: number; readonly cause: unknown }
  | { readonly type: "dialog.dismissed"; readonly attempt: number }
  | { readonly type: "disposed" }

export type OpenCodeImportEffect =
  | { readonly type: "dialog.open"; readonly attempt: number }
  | { readonly type: "dialog.close"; readonly attempt: number }
  | { readonly type: "list.load"; readonly attempt: number; readonly target: OpenCodeImportTarget }
  | {
      readonly type: "prepare.run"
      readonly attempt: number
      readonly target: OpenCodeImportTarget
      readonly session: OpenCodeImportSession
    }
  | {
      readonly type: "import.run"
      readonly attempt: number
      readonly target: OpenCodeImportTarget
      readonly token: string
      readonly info: OpenCodeImportPrepared["info"]
      readonly title: string
      readonly total: number
    }
  | { readonly type: "import.cancel"; readonly attempt: number }
  | { readonly type: "token.release"; readonly token: string }
  | { readonly type: "session.cleanup"; readonly target: OpenCodeImportTarget; readonly sessionID: string }
  | { readonly type: "session.imported"; readonly target: OpenCodeImportTarget; readonly session: SessionInfo }
  | { readonly type: "toast.success"; readonly title: string; readonly count: number }
  | { readonly type: "toast.failed"; readonly cause: unknown }

export type OpenCodeImportTransition = {
  readonly state: OpenCodeImportState
  readonly effects: readonly OpenCodeImportEffect[]
}

const NO_EFFECTS: readonly never[] = Object.freeze([])

export const INITIAL_OPENCODE_IMPORT_STATE: OpenCodeImportState = Object.freeze({ status: "idle", attempt: 0 })

const DISPOSED: OpenCodeImportState = Object.freeze({ status: "disposed" })

export function transitionOpenCodeImport(
  state: OpenCodeImportState,
  event: OpenCodeImportEvent,
): OpenCodeImportTransition {
  // A prepare that lands after the dialog went away still owns a token; release it so the main process drops its map.
  if (event.type === "prepare.succeeded" && (state.status !== "preparing" || state.attempt !== event.attempt)) {
    return { state, effects: [{ type: "token.release", token: event.token }] }
  }

  if (state.status === "disposed") return unchanged(state)

  if (event.type === "disposed") return disposed(state)

  if (state.status === "idle") {
    if (event.type !== "import.requested") return unchanged(state)
    const attempt = state.attempt + 1

    return {
      state: { status: "loading", attempt, target: event.target },
      effects: [
        { type: "dialog.open", attempt },
        { type: "list.load", attempt, target: event.target },
      ],
    }
  }

  // A second Import while the dialog is open or an import runs would start two uploads.
  if (event.type === "import.requested") return unchanged(state)

  if (state.status === "loading") {
    if (event.type === "dialog.dismissed" && event.attempt === state.attempt)
      return { state: idle(state.attempt), effects: NO_EFFECTS }

    if (event.type === "list.succeeded" && event.attempt === state.attempt)
      return {
        state: { status: "ready", attempt: state.attempt, target: state.target, list: event.list },
        effects: NO_EFFECTS,
      }

    if (event.type === "list.failed" && event.attempt === state.attempt)
      return {
        state: { status: "error", attempt: state.attempt, target: state.target, cause: event.cause },
        effects: NO_EFFECTS,
      }

    return unchanged(state)
  }

  if (state.status === "ready") {
    if (event.type === "dialog.dismissed" && event.attempt === state.attempt)
      return { state: idle(state.attempt), effects: NO_EFFECTS }

    if (event.type === "session.selected" && event.attempt === state.attempt)
      return {
        state: {
          status: "preparing",
          attempt: state.attempt,
          target: state.target,
          list: state.list,
          session: event.session,
        },
        effects: [{ type: "prepare.run", attempt: state.attempt, target: state.target, session: event.session }],
      }

    return unchanged(state)
  }

  if (state.status === "error") {
    if (event.type === "dialog.dismissed" && event.attempt === state.attempt)
      return { state: idle(state.attempt), effects: NO_EFFECTS }

    if (event.type === "retry.requested" && event.attempt === state.attempt)
      return {
        state: { status: "loading", attempt: state.attempt, target: state.target },
        effects: [{ type: "list.load", attempt: state.attempt, target: state.target }],
      }

    return unchanged(state)
  }

  if (state.status === "preparing") {
    if (event.type === "dialog.dismissed" && event.attempt === state.attempt)
      return {
        state: idle(state.attempt),
        effects: [{ type: "import.cancel", attempt: state.attempt }],
      }

    if (event.type === "prepare.failed" && event.attempt === state.attempt)
      return {
        state: {
          status: "ready",
          attempt: state.attempt,
          target: state.target,
          list: state.list,
        },
        effects: [{ type: "toast.failed", cause: event.cause }],
      }

    if (event.type === "prepare.succeeded")
      return {
        state: {
          status: "importing",
          attempt: state.attempt,
          target: state.target,
          list: state.list,
          session: state.session,
          token: event.token,
          info: event.info,
          title: event.title,
          total: event.total,
          done: 0,
          imported: undefined,
        },
        effects: [
          {
            type: "import.run",
            attempt: state.attempt,
            target: state.target,
            token: event.token,
            info: event.info,
            title: event.title,
            total: event.total,
          },
        ],
      }

    return unchanged(state)
  }

  if (event.type === "import.created" && event.attempt === state.attempt) {
    if (state.imported?.id === event.session.id) return unchanged(state)

    return { state: { ...state, imported: event.session }, effects: NO_EFFECTS }
  }

  if (event.type === "import.progress" && event.attempt === state.attempt) {
    if (state.done === event.done) return unchanged(state)

    return { state: { ...state, done: event.done }, effects: NO_EFFECTS }
  }

  if (event.type === "import.succeeded" && event.attempt === state.attempt) {
    const session = state.imported ?? event.session

    return {
      state: idle(state.attempt),
      effects: [
        { type: "token.release", token: state.token },
        { type: "dialog.close", attempt: state.attempt },
        { type: "session.imported", target: state.target, session },
        { type: "toast.success", title: state.title, count: state.total },
      ],
    }
  }

  if (event.type === "import.failed" && event.attempt === state.attempt) {
    const cleanup = state.imported
      ? [{ type: "session.cleanup" as const, target: state.target, sessionID: state.imported.id }]
      : []

    return {
      state: {
        status: "ready",
        attempt: state.attempt,
        target: state.target,
        list: state.list,
      },
      effects: [
        { type: "token.release", token: state.token },
        ...cleanup,
        { type: "toast.failed", cause: event.cause },
      ],
    }
  }

  if (event.type === "dialog.dismissed" && event.attempt === state.attempt)
    return {
      state: idle(state.attempt),
      effects: [
        { type: "import.cancel", attempt: state.attempt },
        { type: "token.release", token: state.token },
        ...(state.imported
          ? [{ type: "session.cleanup" as const, target: state.target, sessionID: state.imported.id }]
          : []),
      ],
    }

  return unchanged(state)
}

export function selectOpenCodeImportBusy(state: OpenCodeImportState) {
  return state.status === "preparing" || state.status === "importing"
}

function disposed(state: Exclude<OpenCodeImportState, { status: "disposed" }>): OpenCodeImportTransition {
  if (state.status === "idle") return { state: DISPOSED, effects: NO_EFFECTS }

  if (state.status === "preparing") {
    return {
      state: DISPOSED,
      effects: [
        { type: "import.cancel", attempt: state.attempt },
        { type: "dialog.close", attempt: state.attempt },
      ],
    }
  }

  if (state.status === "importing") {
    return {
      state: DISPOSED,
      effects: [
        { type: "import.cancel", attempt: state.attempt },
        { type: "token.release", token: state.token },
        ...(state.imported
          ? [{ type: "session.cleanup" as const, target: state.target, sessionID: state.imported.id }]
          : []),
        { type: "dialog.close", attempt: state.attempt },
      ],
    }
  }

  return { state: DISPOSED, effects: [{ type: "dialog.close", attempt: state.attempt }] }
}

function idle(attempt: number): OpenCodeImportState {
  return { status: "idle", attempt }
}

function unchanged(state: OpenCodeImportState): OpenCodeImportTransition {
  return { state, effects: NO_EFFECTS }
}
